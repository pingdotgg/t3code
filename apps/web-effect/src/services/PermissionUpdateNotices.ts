import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { sessionStateRetryDelayMs } from "@t3tools/client-runtime/state/session";

import { storedJson } from "../lib/storage.ts";
import * as Environments from "./Environments.ts";

/** An environment whose session on this device predates scoped permissions. */
export const LegacyPermissionEnvironment = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
});
export type LegacyPermissionEnvironment = typeof LegacyPermissionEnvironment.Type;

export const PermissionNoticeChoice = Schema.Literals(["dismiss", "open"]);
export type PermissionNoticeChoice = typeof PermissionNoticeChoice.Type;

/**
 * What the notices act on: the registered environments not yet known to have scoped permissions,
 * whose shown notices stay (any other is withdrawn), and the legacy ones not dismissed.
 */
export interface PermissionEnvironments {
  readonly present: ReadonlyArray<EnvironmentId>;
  readonly legacy: ReadonlyArray<LegacyPermissionEnvironment>;
}

// apps/web's key, so a dismissal reads the same in both apps on one origin.
export const dismissal = (environmentId: EnvironmentId) =>
  storedJson(`t3code:permission-update:v1:${environmentId}`, Schema.Boolean);

/**
 * apps/web's PermissionUpdateNotice data: which connected environments' sessions still carry
 * pre-scope permissions, the dismissals kept in local storage, and App's toast buttons relayed
 * to the notices.
 */
export class PermissionUpdateNotices extends Context.Service<
  PermissionUpdateNotices,
  {
    readonly environments: Stream.Stream<PermissionEnvironments>;
    readonly dismiss: (environmentId: EnvironmentId) => Effect.Effect<void>;
    readonly choose: (
      environmentId: EnvironmentId,
      choice: PermissionNoticeChoice,
    ) => Effect.Effect<void>;
    readonly choices: Stream.Stream<{
      readonly environmentId: EnvironmentId;
      readonly choice: PermissionNoticeChoice;
    }>;
  }
>()("@t3tools/web-effect/services/PermissionUpdateNotices") {}

export const layer = Layer.effect(
  PermissionUpdateNotices,
  Effect.gen(function* () {
    const environments = yield* Environments.Environments;
    const choices = yield* PubSub.unbounded<{
      readonly environmentId: EnvironmentId;
      readonly choice: PermissionNoticeChoice;
    }>();
    const dismissed = (environmentId: EnvironmentId) =>
      Effect.map(
        dismissal(environmentId).get,
        Option.getOrElse(() => false),
      );
    return PermissionUpdateNotices.of({
      // client-runtime's session state: each connection reads the session anew, and a failed
      // read retries on its backoff while that connection stays up.
      environments: Stream.unwrap(
        Effect.gen(function* () {
          const legacyById = yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, boolean>>(
            new Map(),
          );
          const readers = yield* FiberMap.make<EnvironmentId>();
          const read = (environmentId: EnvironmentId) => {
            const attempt = (failures: number): Effect.Effect<boolean> =>
              environments.sessionGrants(environmentId).pipe(
                Effect.map((grants) => grants.legacyPermissions === true),
                Effect.catch(() =>
                  Effect.sleep(sessionStateRetryDelayMs(failures)).pipe(
                    Effect.andThen(Effect.suspend(() => attempt(failures + 1))),
                  ),
                ),
              );
            return attempt(0).pipe(
              Effect.flatMap((legacy) =>
                SubscriptionRef.update(legacyById, (current) =>
                  new Map(current).set(environmentId, legacy),
                ),
              ),
            );
          };
          const connected = new Set<EnvironmentId>();
          // A session being read again counts as unknown until it settles, as apps/web's does.
          const forget = (environmentId: EnvironmentId) =>
            SubscriptionRef.update(legacyById, (current) => {
              if (!current.has(environmentId)) return current;
              const next = new Map(current);
              next.delete(environmentId);
              return next;
            });
          const track = Effect.fnUntraced(function* (
            entries: ReadonlyArray<Environments.EnvironmentEntry>,
          ) {
            for (const entry of entries) {
              const id = entry.environmentId;
              if (entry.phase === "connected") {
                if (!connected.has(id)) {
                  yield* forget(id);
                  yield* FiberMap.run(readers, id, read(id));
                }
                connected.add(id);
              } else if (connected.delete(id)) {
                yield* FiberMap.remove(readers, id);
              }
            }
            const present = new Set(entries.map((entry) => entry.environmentId));
            for (const id of connected) {
              if (present.has(id)) continue;
              connected.delete(id);
              yield* FiberMap.remove(readers, id);
              yield* forget(id);
            }
          });
          return Stream.zipLatest(
            environments.entries.pipe(Stream.tap(track)),
            SubscriptionRef.changes(legacyById),
          ).pipe(
            Stream.mapEffect(
              Effect.fnUntraced(function* ([entries, legacyById]) {
                const legacy: Array<LegacyPermissionEnvironment> = [];
                for (const { environmentId, label } of entries) {
                  if (
                    legacyById.get(environmentId) === true &&
                    !(yield* dismissed(environmentId))
                  ) {
                    legacy.push({ environmentId, label });
                  }
                }
                return {
                  present: entries
                    .filter((entry) => legacyById.get(entry.environmentId) !== false)
                    .map((entry) => entry.environmentId),
                  legacy,
                } satisfies PermissionEnvironments;
              }),
            ),
          );
        }),
      ),
      dismiss: Effect.fn("PermissionUpdateNotices.dismiss")(function* (environmentId) {
        yield* dismissal(environmentId).set(true);
      }),
      choose: Effect.fn("PermissionUpdateNotices.choose")(function* (environmentId, choice) {
        yield* PubSub.publish(choices, { environmentId, choice });
      }),
      choices: Stream.fromPubSub(choices),
    });
  }),
);
