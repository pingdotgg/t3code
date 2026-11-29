import { EnvironmentId, type ServerConfig, type ServerConfigStreamEvent } from "@t3tools/contracts";
import { it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";

import { SshEnvironmentGateway } from "../platform/capabilities.ts";
import * as Persistence from "../platform/persistence.ts";
import type { RpcSession } from "../rpc/session.ts";
import { Connectivity } from "./connectivity.ts";
import * as CredentialStore from "./credentialStore.ts";
import { ConnectionDriver } from "./driver.ts";
import { ConnectionTransientError, RelayConnectionTarget, type ConnectionTarget } from "./model.ts";
import { ConnectionProfileStore } from "./profileStore.ts";
import { PullRequestRoutingPermissions } from "./pullRequestRoutingPermissions.ts";
import { EnvironmentRegistry, layer } from "./registry.ts";
import { connectionRoutes } from "./routes.ts";
import { EnvironmentSupervisor } from "./supervisor.ts";
import { ConnectionWakeups } from "./wakeups.ts";

const environmentId = EnvironmentId.make("environment-relay");
const target = new RelayConnectionTarget({ environmentId, label: "Relay environment" });

it.effect.each(["disconnect", "remove"] as const)(
  "%s during a learned route save retry",
  (action) =>
    Effect.gen(function* () {
      const publish = yield* Deferred.make<void>();
      const firstSaveFinished = yield* Deferred.make<void>();
      const storageStarted = yield* Deferred.make<void>();
      const finishStorage = yield* Deferred.make<void>();
      const removalStarted = yield* Deferred.make<void>();
      const finishRemoval = yield* Deferred.make<void>();
      const attempts = yield* Ref.make(0);
      const storedTargets = yield* Ref.make<ReadonlyArray<ConnectionTarget>>([target]);
      const releasedSessions = yield* Ref.make(0);
      const httpBaseUrl = "https://devbox.tail1234.ts.net/";
      const configEvents = Stream.fromEffect(
        Deferred.await(publish).pipe(
          Effect.as({
            version: 1,
            type: "snapshot",
            config: {
              directEndpoints: [{ kind: "tailnet", httpBaseUrl }],
            } as unknown as ServerConfig,
          } satisfies ServerConfigStreamEvent),
        ),
      ).pipe(
        Stream.concat(
          Stream.fromEffect(Deferred.succeed(firstSaveFinished, undefined)).pipe(Stream.drain),
        ),
        Stream.concat(Stream.never),
      );
      const dependencies = Layer.mergeAll(
        Layer.mock(Persistence.ConnectionTargetStore)({
          list: Ref.get(storedTargets),
          listDisabled: Effect.succeed([]),
        }),
        Layer.mock(Persistence.ConnectionRegistrationStore)({
          setRoutes: (_environmentId, routes) =>
            Deferred.succeed(storageStarted, undefined).pipe(
              Effect.andThen(Deferred.await(finishStorage)),
              Effect.andThen(Ref.set(storedTargets, routes)),
            ),
          remove: () =>
            Deferred.succeed(removalStarted, undefined).pipe(
              Effect.andThen(Deferred.await(finishRemoval)),
              Effect.andThen(Ref.set(storedTargets, [])),
            ),
        }),
        Layer.mock(ConnectionProfileStore)({
          get: () => Effect.succeedNone,
          put: () =>
            Ref.updateAndGet(attempts, (count) => count + 1).pipe(
              Effect.flatMap((count) =>
                count === 1
                  ? new ConnectionTransientError({
                      reason: "remote-unavailable",
                      detail: "Temporary storage failure",
                    })
                  : Effect.void,
              ),
            ),
        }),
        Layer.mock(Persistence.EnvironmentCacheStore)({ clear: () => Effect.void }),
        Layer.mock(Persistence.EnvironmentOwnedDataCleanup)({ clear: () => Effect.void }),
        Layer.mock(PullRequestRoutingPermissions)({ forget: () => Effect.void }),
        Layer.mock(SshEnvironmentGateway)({}),
        CredentialStore.layerMemory(),
        Layer.succeed(Connectivity, {
          status: Effect.succeed("online" as const),
          changes: Stream.never,
        }),
        Layer.succeed(ConnectionWakeups, { changes: Stream.never }),
        Layer.mock(ConnectionDriver)({
          connect: () =>
            Effect.acquireRelease(
              Effect.succeed({
                prepared: {
                  environmentId,
                  label: target.label,
                  httpBaseUrl,
                  socketUrl: "wss://devbox.tail1234.ts.net/ws",
                  httpAuthorization: null,
                  target,
                },
                session: {
                  client: {} as RpcSession["client"],
                  initialConfig: Effect.die("Unexpected initial configuration read"),
                  subscribeServerConfig: () => configEvents,
                  ready: Effect.void,
                  probe: Effect.void,
                  inboundFrames: Effect.succeed(0),
                  awaitingReply: Effect.succeed(false),
                  closed: Effect.never,
                } satisfies RpcSession,
                refusedRouteIds: [],
              }),
              () => Ref.update(releasedSessions, (count) => count + 1),
            ),
          preflight: () => Effect.succeed("unchecked"),
        }),
      );
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry;
        yield* registry.start;
        if (action === "remove") {
          yield* Deferred.succeed(publish, undefined);
          yield* Deferred.await(firstSaveFinished);
          const removal = yield* registry.remove(environmentId).pipe(Effect.forkChild);
          yield* Deferred.await(removalStarted);
          yield* TestClock.adjust("2 seconds");
          yield* Deferred.succeed(finishRemoval, undefined);
          yield* Fiber.join(removal);
          expect((yield* SubscriptionRef.get(registry.entries)).has(environmentId)).toBe(false);
          expect(yield* Ref.get(storedTargets)).toEqual([]);
          return;
        }

        yield* registry.run(
          environmentId,
          Effect.gen(function* () {
            const supervisor = yield* EnvironmentSupervisor;
            yield* Deferred.succeed(publish, undefined);
            yield* Deferred.await(firstSaveFinished);
            yield* TestClock.adjust("2 seconds");
            yield* Deferred.await(storageStarted);
            yield* supervisor.disconnect;
            yield* TestClock.adjust(0);
            yield* Deferred.succeed(finishStorage, undefined);
            yield* TestClock.adjust(0);
          }),
        );
        const entry = (yield* SubscriptionRef.get(registry.entries)).get(environmentId);
        expect(entry && connectionRoutes(entry).map((route) => route.target)).toEqual(
          yield* Ref.get(storedTargets),
        );
        expect(yield* Ref.get(storedTargets)).toHaveLength(2);
        expect(yield* Ref.get(releasedSessions)).toBe(1);
      }).pipe(Effect.provide(layer.pipe(Layer.provide(dependencies))));
    }),
);
