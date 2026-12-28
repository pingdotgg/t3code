import {
  RelayPresenceHostState,
  RelayPresencePublishAnswer,
  RelayPresenceState,
} from "@t3tools/contracts/relay";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as ActivityAccount from "../../src/activity/activityAccount.ts";
import * as ActivityObjects from "../../src/activity/ActivityObjects.ts";
import * as ActivityShadow from "../../src/activity/ActivityShadow.ts";
import * as PermissionWatermarkStore from "../../src/activity/PermissionWatermarkStore.ts";
import { makePushTransport } from "../../src/activity/pushTransport.ts";
import type { PresenceVisitor } from "../../src/activity/PresenceStore.ts";
import { makePublishBudget, type PublishBudget } from "../../src/activity/publishBudget.ts";
import * as PushTokenOwnerStore from "../../src/activity/PushTokenOwnerStore.ts";
import type { PublishComparison } from "../../src/activity/shadowPublish.ts";
import { tokenDigest } from "../../src/activity/tokenClaims.ts";
import * as ApnsClient from "../../src/agentActivity/ApnsClient.ts";
import * as ApnsProviderTokens from "../../src/agentActivity/ApnsProviderTokens.ts";
import * as FcmAssertionSigner from "../../src/agentActivity/FcmAssertionSigner.ts";
import * as FcmClient from "../../src/agentActivity/FcmClient.ts";
import type * as RelayConfiguration from "../../src/Config.ts";
import { verifyPublish } from "../../src/environments/EnvironmentPublishSignatures.ts";
import * as WebCrypto from "../../src/WebCrypto.ts";

const decodeMessage = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Union([RelayPresenceState, RelayPresenceHostState, RelayPresencePublishAnswer]),
  ),
);

export interface FakePresenceSocket {
  readonly userId: string;
  readonly visitor: PresenceVisitor;
  readonly openedAt: number;
  /** What a client heard. */
  readonly received: Array<RelayPresenceState>;
  /** What a host heard. */
  readonly answers: Array<RelayPresenceHostState | RelayPresencePublishAnswer>;
  closedWith: number | null;
  readonly send: (message: string) => Effect.Effect<void>;
  readonly close: (code: number, reason: string) => Effect.Effect<void>;
}

/** One in-memory SQLite database per object, running the objects' real stores. */
const makeObjects = (
  scope: Scope.Scope,
  migrate: Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient>,
) => {
  const objects = new Map<string, Context.Context<SqlClient.SqlClient>>();
  const open = Effect.fnUntraced(function* (name: string) {
    const existing = objects.get(name);
    if (existing !== undefined) return existing;
    const database = yield* Layer.build(NodeSqliteClient.layer({ filename: ":memory:" }));
    yield* migrate.pipe(Effect.provide(database));
    objects.set(name, database);
    return database;
  });
  return {
    names: objects,
    run: <A, E>(name: string, effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
      open(name).pipe(
        Effect.flatMap((database) => Effect.provide(effect, database)),
        Effect.provideService(Scope.Scope, scope),
        Effect.orDie,
      ),
  };
};

const layerSignature = Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto));

/** Stands in for the activity Worker: the same code, called without Durable Objects. */
export const makeFakeActivityWorker = Effect.fnUntraced(function* (
  config: RelayConfiguration.PushCredentials,
  httpClient: HttpClient.HttpClient,
  takesPublishes: boolean,
) {
  const scope = yield* Effect.scope;
  const accounts = makeObjects(scope, ActivityAccount.migrate);
  const tokenOwners = makeObjects(scope, PushTokenOwnerStore.migrate);
  const watermarks = makeObjects(scope, PermissionWatermarkStore.migrate);
  const alarms = new Map<string, number>();
  const comparisons: Array<{ readonly userId: string; readonly comparison: PublishComparison }> =
    [];
  const failedObservations: Array<string> = [];
  const unreachable = new Set<string>();
  /** Accounts whose object applies copies, but whose replies never arrive. */
  const losesReplies = new Set<string>();
  const faults: {
    /** This many token owners fail to answer before a send, as while they restart. */
    ownerFailures: number;
    /** Runs once, after a copy left Postgres and before its object has it. */
    beforeCopy: Effect.Effect<void> | null;
    /** Runs once, after an object handed its account back and before Postgres has it. */
    afterHandBack: Effect.Effect<void> | null;
  } = { ownerFailures: 0, beforeCopy: null, afterHandBack: null };

  const pushClients = yield* Layer.build(
    Layer.mergeAll(
      ApnsClient.layer.pipe(Layer.provide(ApnsProviderTokens.layer)),
      FcmClient.layerWith(config.fcmServiceAccount).pipe(
        Layer.provide(FcmAssertionSigner.layer),
        Layer.provide(Layer.succeed(WebCrypto.WebCrypto, { subtle: globalThis.crypto.subtle })),
      ),
      Digest.layerWebCrypto,
    ).pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, httpClient))),
  );

  const sockets: Array<FakePresenceSocket> = [];
  const budgets = new Map<string, PublishBudget>();

  const makeAccount = Effect.fnUntraced(function* (userId: string) {
    return ActivityAccount.makeActivityAccount<never>({
      userId,
      takesPublishes,
      publishBudget: budgets.get(userId) ?? budgets.set(userId, makePublishBudget()).get(userId)!,
      verifyPublish: (input) => verifyPublish(input).pipe(Effect.provide(layerSignature)),
      sockets: Effect.sync(() =>
        sockets.filter((socket) => socket.userId === userId && socket.closedWith === null),
      ),
      run: (effect) => accounts.run(userId, effect),
      getAlarm: Effect.sync(() => alarms.get(userId) ?? null),
      setAlarm: (at) =>
        Effect.sync(() => {
          if (at === null) alarms.delete(userId);
          else alarms.set(userId, at);
        }),
      readWatermark: watermarks.run("permissions", PermissionWatermarkStore.read),
      tokenOwner: (digest) => ({
        claim: (claim) => tokenOwners.run(digest, PushTokenOwnerStore.claim(claim)),
        release: (release) => tokenOwners.run(digest, PushTokenOwnerStore.release(release)),
        isHeldBy: (holder) =>
          Effect.suspend(() => {
            if (faults.ownerFailures === 0) {
              return tokenOwners.run(digest, PushTokenOwnerStore.isHeldBy(holder));
            }
            faults.ownerFailures -= 1;
            return Effect.die(new Error("the token's owner restarted"));
          }),
      }),
      transport: yield* makePushTransport({ userId, apns: config.apns }).pipe(
        Effect.provide(pushClients),
      ),
    });
  });

  const call = <A>(
    operation: ActivityObjects.ActivityObjectError["operation"],
    userId: string,
    use: (account: Effect.Success<ReturnType<typeof makeAccount>>) => Effect.Effect<A>,
  ) =>
    unreachable.has(userId)
      ? Effect.fail(
          new ActivityObjects.ActivityObjectError({ operation, cause: new Error("unreachable") }),
        )
      : Effect.flatMap(makeAccount(userId), use);

  const service = ActivityObjects.ActivityObjects.of({
    applyCopy: Effect.fnUntraced(function* ({ userId, copy }) {
      const { beforeCopy } = faults;
      faults.beforeCopy = null;
      if (beforeCopy !== null) yield* beforeCopy;
      const applied = yield* call("apply-copy", userId, (account) => account.applyCopy(copy));
      const { afterHandBack } = faults;
      if (applied.handedBack && afterHandBack !== null) {
        faults.afterHandBack = null;
        yield* afterHandBack;
      }
      if (!losesReplies.has(userId)) return applied;
      return yield* new ActivityObjects.ActivityObjectError({
        operation: "apply-copy",
        cause: new Error("the reply was lost"),
      });
    }),
    observePublish: ({ userId, observation }) =>
      call("observe-publish", userId, (account) =>
        account.observePublish(observation).pipe(
          Effect.tap((comparison) =>
            Effect.sync(() => void comparisons.push({ userId, comparison })),
          ),
          // The relay only logs this, so a story would pass without comparing anything.
          Effect.onError(() => Effect.sync(() => void failedObservations.push(userId))),
        ),
      ),
    advanceWatermark: (watermark) =>
      watermarks.run("permissions", PermissionWatermarkStore.advance(watermark)),
    publish: ({ userId, publish }) =>
      call("publish", userId, (account) => account.publish(publish)),
    registerDevice: ({ userId, ...input }) =>
      call("register-device", userId, (account) => account.registerDevice(input)),
    registerLiveActivity: ({ userId, ...input }) =>
      call("register-live-activity", userId, (account) => account.registerLiveActivity(input)),
    unregisterDevice: ({ userId, ...input }) =>
      call("unregister-device", userId, (account) => account.unregisterDevice(input)),
    readAccount: ({ userId }) => call("read-account", userId, (account) => account.read()),
    openPresence: ({ userId, visitor }) =>
      call("open-presence", userId, (account) =>
        Effect.gen(function* () {
          const socket: FakePresenceSocket = {
            userId,
            visitor,
            openedAt: yield* Clock.currentTimeMillis,
            received: [],
            answers: [],
            closedWith: null,
            send: (message) =>
              Effect.sync(() => {
                const decoded = decodeMessage(message);
                if (decoded.type === "state") socket.received.push(decoded);
                else socket.answers.push(decoded);
              }),
            close: (code) =>
              Effect.sync(() => {
                socket.closedWith = code;
              }),
          };
          sockets.push(socket);
          yield* account.presence.opened(socket);
          return HttpServerResponse.empty({ status: 200 });
        }),
      ),
    hostRequestsChanged: ({ userId }) =>
      call("host-requests-changed", userId, (account) => account.presence.hostRequestsChanged()),
    claimToken: Effect.fnUntraced(function* ({ token, ...claim }) {
      const digest = yield* tokenDigest(token.platform, token.kind, token.token);
      return yield* tokenOwners.run(
        digest,
        PushTokenOwnerStore.claim({ holder: PushTokenOwnerStore.NO_OBJECT, ...claim }),
      );
    }),
  });

  /** Fires every alarm that is due, and those it sets for now, like the platform would. */
  const fireAlarms = Effect.gen(function* () {
    for (let round = 0; round < 50; round += 1) {
      const now = yield* Clock.currentTimeMillis;
      const due = [...alarms].filter(([, at]) => at <= now).map(([userId]) => userId);
      if (due.length === 0) return;
      for (const userId of due) {
        alarms.delete(userId);
        if (unreachable.has(userId)) continue;
        // The platform runs an alarm again if the object died while handling it.
        yield* (yield* makeAccount(userId))
          .alarm()
          .pipe(Effect.onError(() => Effect.sync(() => alarms.set(userId, now))));
      }
    }
    return yield* Effect.die(new Error("Activity alarms never settle"));
  });

  return {
    accounts,
    sockets,
    /** The host or client goes away, and the platform tells the object. */
    receive: Effect.fnUntraced(function* (socket: FakePresenceSocket, message: string) {
      yield* (yield* makeAccount(socket.userId)).receive(socket, message);
    }),
    disconnect: Effect.fnUntraced(function* (socket: FakePresenceSocket) {
      socket.closedWith ??= 1006;
      yield* (yield* makeAccount(socket.userId)).presence.closed(socket.visitor);
    }),
    tokenHolder: (token: ActivityObjects.DeviceToken) =>
      tokenDigest(token.platform, token.kind, token.token).pipe(
        Effect.flatMap((digest) => tokenOwners.run(digest, PushTokenOwnerStore.holder)),
      ),
    alarms,
    fireAlarms,
    watermark: watermarks.run("permissions", PermissionWatermarkStore.read),
    comparisons,
    failedObservations,
    unreachable,
    losesReplies,
    faults,
    layer: Layer.merge(
      Layer.succeed(ActivityObjects.ActivityObjects, service),
      // Runs before the response, so a step sees its effects.
      Layer.succeed(ActivityShadow.ActivityBackground, { run: (work) => work }),
    ),
  };
});
