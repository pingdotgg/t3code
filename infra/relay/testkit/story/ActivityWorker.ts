import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as ActivityAccountStore from "../../src/activity/ActivityAccountStore.ts";
import * as ActivityObjects from "../../src/activity/ActivityObjects.ts";
import * as ActivityShadow from "../../src/activity/ActivityShadow.ts";
import * as PermissionWatermarkStore from "../../src/activity/PermissionWatermarkStore.ts";
import * as PushTokenOwnerStore from "../../src/activity/PushTokenOwnerStore.ts";
import { observePublish, type PublishComparison } from "../../src/activity/shadowPublish.ts";
import {
  claimDeviceTokens,
  releaseDroppedTokens,
  tokenDigest,
  type TokenKind,
} from "../../src/activity/tokenClaims.ts";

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

/** Stands in for the activity Worker: the same stores, called without Durable Objects. */
export const makeFakeActivityWorker = Effect.gen(function* () {
  const scope = yield* Effect.scope;
  const accounts = makeObjects(scope, ActivityAccountStore.migrate);
  const tokenOwners = makeObjects(scope, PushTokenOwnerStore.migrate);
  const watermarks = makeObjects(scope, PermissionWatermarkStore.migrate);
  const comparisons: Array<{ readonly userId: string; readonly comparison: PublishComparison }> =
    [];
  const refusedTokens: Array<{ readonly userId: string; readonly refused: number }> = [];
  const failedObservations: Array<string> = [];
  const unreachable = new Set<string>();

  const reach = <A>(
    operation: ActivityObjects.ActivityObjectError["operation"],
    userId: string,
    effect: Effect.Effect<A>,
  ) =>
    unreachable.has(userId)
      ? Effect.fail(
          new ActivityObjects.ActivityObjectError({ operation, cause: new Error("unreachable") }),
        )
      : effect;

  const service = ActivityObjects.ActivityObjects.of({
    applyCopy: ({ userId, copy }) =>
      reach(
        "apply-copy",
        userId,
        Effect.gen(function* () {
          const after = copy.state?.devices ?? [];
          yield* releaseDroppedTokens({
            userId,
            before: yield* accounts.run(userId, ActivityAccountStore.devices),
            after,
            release: (digest, release) =>
              tokenOwners.run(digest, PushTokenOwnerStore.release(release)),
          });
          const generation = yield* accounts.run(userId, ActivityAccountStore.applyCopy(copy));
          const { refused } = yield* claimDeviceTokens({
            userId,
            devices: after,
            claim: (digest, claim) => tokenOwners.run(digest, PushTokenOwnerStore.claim(claim)),
          });
          if (refused > 0) refusedTokens.push({ userId, refused });
          return { generation };
        }),
      ),
    observePublish: ({ userId, observation }) =>
      reach(
        "observe-publish",
        userId,
        accounts.run(userId, observePublish(observation)).pipe(
          Effect.tap((comparison) =>
            Effect.sync(() => void comparisons.push({ userId, comparison })),
          ),
          // The relay only logs this, so a story would pass without comparing anything.
          Effect.onError(() => Effect.sync(() => void failedObservations.push(userId))),
        ),
      ),
    advanceWatermark: (watermark) =>
      watermarks.run("permissions", PermissionWatermarkStore.advance(watermark)),
  });

  return {
    accounts,
    watermark: watermarks.run("permissions", PermissionWatermarkStore.read),
    comparisons,
    failedObservations,
    refusedTokens,
    tokenHolder: (platform: "ios" | "android", kind: TokenKind, token: string) =>
      tokenDigest(platform, kind, token).pipe(
        Effect.flatMap((digest) => tokenOwners.run(digest, PushTokenOwnerStore.holder)),
      ),
    unreachable,
    layer: Layer.merge(
      Layer.succeed(ActivityObjects.ActivityObjects, service),
      // Runs before the response, so a step sees its effects.
      Layer.succeed(ActivityShadow.ActivityBackground, { run: (work) => work }),
    ),
  };
});
