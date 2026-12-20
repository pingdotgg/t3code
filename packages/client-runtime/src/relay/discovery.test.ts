import { EnvironmentId, ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts";
import type {
  RelayClientEnvironmentRecord,
  RelayEnvironmentStatusResponse,
} from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { Atom, AtomRegistry } from "effect/reactivity";

import * as ManagedRelay from "./managedRelay.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import { orchestrationProtocolCompatibilityError } from "../connection/compatibility.ts";
import * as Connectivity from "../connection/connectivity.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import {
  ConnectionBlockedError,
  NO_REFUSED_ROUTES,
  type NetworkStatus,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import * as RelayEnvironmentDiscovery from "./discovery.ts";
import { createRelayEnvironmentDiscoveryAtoms } from "../state/relayDiscovery.ts";

const environments = [
  {
    environmentId: EnvironmentId.make("environment-1"),
    label: "Environment One",
    endpoint: {
      httpBaseUrl: "https://one.example.test",
      wsBaseUrl: "wss://one.example.test",
      providerKind: "cloudflare_tunnel",
    },
    linkedAt: "2026-06-01T00:00:00.000Z",
  },
  {
    environmentId: EnvironmentId.make("environment-2"),
    label: "Environment Two",
    endpoint: {
      httpBaseUrl: "https://two.example.test",
      wsBaseUrl: "wss://two.example.test",
      providerKind: "cloudflare_tunnel",
    },
    linkedAt: "2026-06-01T00:00:00.000Z",
  },
] satisfies ReadonlyArray<RelayClientEnvironmentRecord>;

function status(
  environment: RelayClientEnvironmentRecord,
  value: "online" | "offline",
): RelayEnvironmentStatusResponse {
  return {
    environmentId: environment.environmentId,
    endpoint: environment.endpoint,
    status: value,
    checkedAt: "2026-06-01T00:00:00.000Z",
  };
}

const makeHarness = Effect.fn("RelayDiscoveryTest.makeHarness")(function* () {
  const networkStatus = yield* SubscriptionRef.make<NetworkStatus>("online");
  const listCalls = yield* Ref.make(0);
  const listCallCount = yield* SubscriptionRef.make(0);
  const statusCalls = yield* Ref.make(0);
  const listedEnvironments =
    yield* Ref.make<ReadonlyArray<RelayClientEnvironmentRecord>>(environments);
  const listFailure = yield* Ref.make<ManagedRelay.ManagedRelayClientError | null>(null);
  const secondListCall = yield* Deferred.make<void>();
  const clerkToken = yield* Ref.make<string | null>("clerk-token");
  const sessionIdentity = { accountId: "account-1" };
  const wakeups = yield* SubscriptionRef.make<{
    readonly sequence: number;
    readonly reason: ConnectionWakeups.ConnectionWakeup;
  }>({
    sequence: 0,
    reason: "application-active",
  });
  const statusRequests = yield* Ref.make(
    new Map<
      string,
      Deferred.Deferred<RelayEnvironmentStatusResponse, ManagedRelay.ManagedRelayClientError>
    >(),
  );
  for (const environment of environments) {
    const request = yield* Deferred.make<
      RelayEnvironmentStatusResponse,
      ManagedRelay.ManagedRelayClientError
    >();
    yield* Ref.update(statusRequests, (current) => {
      const next = new Map(current);
      next.set(environment.environmentId, request);
      return next;
    });
  }

  const client = ManagedRelay.ManagedRelayClient.of({
    relayUrl: "https://relay.example.test",
    listEnvironments: () =>
      Effect.gen(function* () {
        const count = yield* Ref.updateAndGet(listCalls, (current) => current + 1);
        if (count >= 2) {
          yield* Deferred.succeed(secondListCall, undefined);
        }
        const failure = yield* Ref.get(listFailure);
        const listed = yield* Ref.get(listedEnvironments);
        // Published after the reply is fixed, so a waiting test cannot change this call's answer.
        yield* SubscriptionRef.set(listCallCount, count);
        if (failure) {
          return yield* failure;
        }
        return listed;
      }),
    getEnvironmentStatus: ({ environmentId }) =>
      Ref.update(statusCalls, (current) => current + 1).pipe(
        Effect.andThen(Ref.get(statusRequests)),
        Effect.flatMap((requests) => Deferred.await(requests.get(environmentId)!)),
      ),
    listDevices: () => Effect.die("unused"),
    createEnvironmentLinkChallenge: () => Effect.die("unused"),
    linkEnvironment: () => Effect.die("unused"),
    unlinkEnvironment: () => Effect.die("unused"),
    getT3ChatLink: () => Effect.die("unused"),
    createT3ChatLinkRequest: () => Effect.die("unused"),
    unlinkT3Chat: () => Effect.die("unused"),
    listHostRequests: () => Effect.die("unused"),
    approveHostRequest: () => Effect.die("unused"),
    rejectHostRequest: () => Effect.die("unused"),
    connectEnvironment: () => Effect.die("unused"),
    registerDevice: () => Effect.die("unused"),
    unregisterDevice: () => Effect.die("unused"),
    registerLiveActivity: () => Effect.die("unused"),
    getAgentActivitySnapshot: () => Effect.die("unused"),
    resetTokenCache: Effect.void,
  } satisfies ManagedRelay.ManagedRelayClient["Service"]);
  const connectivity = Connectivity.Connectivity.of({
    status: SubscriptionRef.get(networkStatus),
    changes: SubscriptionRef.changes(networkStatus),
  });
  const layer = RelayEnvironmentDiscovery.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ManagedRelay.ManagedRelayClient, client),
        Layer.succeed(
          ClientCapabilities.CloudSession,
          ClientCapabilities.CloudSession.of({
            identity: Ref.get(clerkToken).pipe(
              Effect.map((token) =>
                token === null ? Option.none() : Option.some(sessionIdentity),
              ),
            ),
            clerkToken: Ref.get(clerkToken).pipe(
              Effect.filterOrFail(
                (token) => token !== null,
                () =>
                  new ConnectionBlockedError({
                    reason: "authentication",
                    detail: "Signed out.",
                  }),
              ),
            ),
          }),
        ),
        Layer.succeed(Connectivity.Connectivity, connectivity),
        Layer.succeed(
          ConnectionWakeups.ConnectionWakeups,
          ConnectionWakeups.ConnectionWakeups.of({
            changes: SubscriptionRef.changes(wakeups).pipe(
              Stream.drop(1),
              Stream.map((event) => event.reason),
            ),
          }),
        ),
      ),
    ),
  );

  return {
    layer,
    listCalls,
    awaitListCalls: (count: number) =>
      SubscriptionRef.changes(listCallCount).pipe(
        Stream.filter((current) => current >= count),
        Stream.runHead,
      ),
    holdStatuses: Effect.gen(function* () {
      const held = new Map<
        string,
        Deferred.Deferred<RelayEnvironmentStatusResponse, ManagedRelay.ManagedRelayClientError>
      >();
      for (const environment of environments) {
        held.set(
          environment.environmentId,
          yield* Deferred.make<
            RelayEnvironmentStatusResponse,
            ManagedRelay.ManagedRelayClientError
          >(),
        );
      }
      yield* Ref.set(statusRequests, held);
      return held;
    }),
    listedEnvironments,
    listFailure,
    clerkToken,
    networkStatus,
    secondListCall,
    statusCalls,
    statusRequests,
    wake: (reason: ConnectionWakeups.ConnectionWakeup) =>
      SubscriptionRef.update(wakeups, (event) => ({
        sequence: event.sequence + 1,
        reason,
      })),
  };
});

describe("RelayEnvironmentDiscovery", () => {
  it.effect("fetches a fresh list after removal while an older refresh is checking statuses", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        const atoms = createRelayEnvironmentDiscoveryAtoms(
          Atom.runtime(
            Layer.succeed(RelayEnvironmentDiscovery.RelayEnvironmentDiscovery, discovery),
          ),
        );
        const registry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));

        const refresh = yield* Effect.forkChild(
          Effect.exit(atoms.refresh.run(registry, undefined)),
          { startImmediately: true },
        );
        yield* SubscriptionRef.changes(discovery.state).pipe(
          Stream.filter((state) => state.environments.size === environments.length),
          Stream.runHead,
        );
        const coalescedRefresh = yield* Effect.forkChild(
          Effect.exit(atoms.refresh.run(registry, undefined)),
          { startImmediately: true },
        );
        yield* Ref.set(harness.listedEnvironments, [environments[1]!]);
        const mutationRefresh = yield* Effect.forkChild(
          Effect.exit(atoms.refreshAfterMutation.run(registry, undefined)),
          { startImmediately: true },
        );

        const requests = yield* Ref.get(harness.statusRequests);
        for (const environment of environments) {
          yield* Deferred.succeed(
            requests.get(environment.environmentId)!,
            status(environment, "online"),
          );
        }
        const results = yield* Fiber.joinAll([refresh, coalescedRefresh, mutationRefresh]);
        for (const result of results) {
          expect(result._tag).toBe("Success");
        }
        expect(yield* Ref.get(harness.listCalls)).toBe(2);
        const complete = yield* SubscriptionRef.get(discovery.state);
        expect([...complete.environments.keys()]).toEqual([environments[1]!.environmentId]);
        expect(complete.refreshing).toBe(false);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("publishes each environment status as soon as that lookup completes", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        const refreshFiber = yield* Effect.forkChild(discovery.refresh);

        const checking = yield* SubscriptionRef.changes(discovery.state).pipe(
          Stream.filter((state) => state.environments.size === 2),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(
          [...checking.environments.values()].every((entry) => entry.availability === "checking"),
        ).toBe(true);

        const requests = yield* Ref.get(harness.statusRequests);
        yield* Deferred.succeed(requests.get(environments[1]!.environmentId)!, {
          ...status(environments[1]!, "online"),
          descriptor: {
            environmentId: environments[1]!.environmentId,
            label: "Renamed server",
            defaultLabel: "Detected host",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.1.7",
            capabilities: { repositoryIdentity: true },
          },
        });

        const partiallyResolved = yield* SubscriptionRef.changes(discovery.state).pipe(
          Stream.filter(
            (state) =>
              state.environments.get(environments[1]!.environmentId)?.availability === "online",
          ),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(
          partiallyResolved.environments.get(environments[0]!.environmentId)?.availability,
        ).toBe("checking");
        expect(
          partiallyResolved.environments.get(environments[1]!.environmentId)?.environment.label,
        ).toBe("Renamed server");

        yield* Deferred.succeed(
          requests.get(environments[0]!.environmentId)!,
          status(environments[0]!, "offline"),
        );
        yield* Fiber.join(refreshFiber);

        const complete = yield* SubscriptionRef.get(discovery.state);
        expect(complete.environments.get(environments[0]!.environmentId)?.availability).toBe(
          "offline",
        );
        expect(complete.refreshing).toBe(false);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("reports an environment as unregistered only once the relay list has loaded", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        const listed = environments[0]!.environmentId;
        const deregistered = "deregistered-environment";
        const before = yield* SubscriptionRef.get(discovery.state);
        expect(RelayEnvironmentDiscovery.relayEnvironmentRegistration(before, deregistered)).toBe(
          "unknown",
        );

        const requests = yield* Ref.get(harness.statusRequests);
        for (const environment of environments) {
          yield* Deferred.succeed(
            requests.get(environment.environmentId)!,
            status(environment, "online"),
          );
        }
        yield* discovery.refresh;

        const after = yield* SubscriptionRef.get(discovery.state);
        expect(RelayEnvironmentDiscovery.relayEnvironmentRegistration(after, listed)).toBe(
          "registered",
        );
        expect(RelayEnvironmentDiscovery.relayEnvironmentRegistration(after, deregistered)).toBe(
          "unregistered",
        );
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "preserves discovered rows while offline and refreshes after connectivity returns",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* Effect.gen(function* () {
          const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
          const requests = yield* Ref.get(harness.statusRequests);
          for (const environment of environments) {
            yield* Deferred.succeed(
              requests.get(environment.environmentId)!,
              status(environment, "online"),
            );
          }
          yield* discovery.refresh;

          const offlineFiber = yield* SubscriptionRef.changes(discovery.state).pipe(
            Stream.filter((state) => state.offline),
            Stream.runHead,
            Effect.forkChild,
          );
          yield* SubscriptionRef.set(harness.networkStatus, "offline");
          yield* Fiber.join(offlineFiber);
          expect((yield* SubscriptionRef.get(discovery.state)).environments.size).toBe(2);

          yield* SubscriptionRef.set(harness.networkStatus, "online");
          yield* Deferred.await(harness.secondListCall);
          expect(yield* Ref.get(harness.listCalls)).toBe(2);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("clears previously discovered rows when a refresh fails", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        const requests = yield* Ref.get(harness.statusRequests);
        for (const environment of environments) {
          yield* Deferred.succeed(
            requests.get(environment.environmentId)!,
            status(environment, "online"),
          );
        }
        yield* discovery.refresh;
        expect((yield* SubscriptionRef.get(discovery.state)).environments.size).toBe(2);

        yield* Ref.set(
          harness.listFailure,
          new ManagedRelay.ManagedRelayRequestFailedError({
            action: "list relay-managed environments",
            cause: new Error("Relay request failed."),
          }),
        );
        yield* discovery.refresh;

        const failed = yield* SubscriptionRef.get(discovery.state);
        expect(failed.environments.size).toBe(0);
        expect(Option.isSome(failed.error)).toBe(true);
        expect(
          RelayEnvironmentDiscovery.relayEnvironmentRegistration(
            failed,
            environments[0]!.environmentId,
          ),
        ).toBe("unknown");
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("refreshes proactively when credentials change before any manual refresh", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        const requests = yield* Ref.get(harness.statusRequests);
        for (const environment of environments) {
          yield* Deferred.succeed(
            requests.get(environment.environmentId)!,
            status(environment, "online"),
          );
        }

        // Let the scoped wakeup subscription start before emitting, mirroring
        // a real sign-in which always happens long after service start.
        yield* Effect.yieldNow;

        yield* harness.wake("credentials-changed");
        const populated = yield* SubscriptionRef.changes(discovery.state).pipe(
          Stream.filter(
            (state) => state.environments.size === environments.length && !state.refreshing,
          ),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(Option.isNone(populated.error)).toBe(true);
        expect(yield* Ref.get(harness.listCalls)).toBe(1);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect.each(["application-active"] as const)(
    "lists the account again when the app returns to the foreground (%s)",
    (reason) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* Ref.set(harness.listedEnvironments, [environments[0]!]);
        yield* Effect.gen(function* () {
          const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
          const requests = yield* Ref.get(harness.statusRequests);
          for (const environment of environments) {
            yield* Deferred.succeed(
              requests.get(environment.environmentId)!,
              status(environment, "online"),
            );
          }
          // Let the scoped connectivity and wakeup subscriptions start before signing in.
          yield* Effect.yieldNow;
          yield* harness.wake("credentials-changed");
          const signedIn = yield* SubscriptionRef.changes(discovery.state).pipe(
            Stream.filter((state) => state.listed && !state.refreshing),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          );
          expect([...signedIn.environments.keys()]).toEqual([environments[0]!.environmentId]);

          yield* Ref.set(harness.listedEnvironments, environments);
          yield* harness.wake(reason);
          const relisted = yield* SubscriptionRef.changes(discovery.state).pipe(
            Stream.filter(
              (state) => state.environments.size === environments.length && !state.refreshing,
            ),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          );
          expect([...relisted.environments.keys()]).toEqual(
            environments.map((environment) => environment.environmentId),
          );
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
  );

  it.effect("keeps listed rows when the foreground check cannot list the account", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        const requests = yield* Ref.get(harness.statusRequests);
        for (const environment of environments) {
          yield* Deferred.succeed(
            requests.get(environment.environmentId)!,
            status(environment, "online"),
          );
        }
        yield* Effect.yieldNow;
        yield* discovery.refresh;
        const settled = yield* SubscriptionRef.get(discovery.state);

        yield* Ref.set(
          harness.listFailure,
          new ManagedRelay.ManagedRelayRequestFailedError({
            action: "list relay-managed environments",
            cause: new Error("Relay request failed."),
          }),
        );
        yield* harness.wake("application-active");
        yield* Deferred.await(harness.secondListCall);

        const after = yield* SubscriptionRef.get(discovery.state);
        expect(after).toBe(settled);
        expect(after.environments.size).toBe(environments.length);
        expect(Option.isNone(after.error)).toBe(true);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect(
    "sees a host updated in the background when its T3 Connect registration is unchanged",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const host = environments[0]!;
        yield* Ref.set(harness.listedEnvironments, [host]);
        const onlineWithProtocol = (
          protocol: number,
          version: string,
        ): RelayEnvironmentStatusResponse => ({
          ...status(host, "online"),
          descriptor: {
            environmentId: host.environmentId,
            label: host.label,
            platform: { os: "linux", arch: "x64" },
            serverVersion: version,
            orchestrationProtocolVersion: protocol,
            capabilities: { repositoryIdentity: true },
          },
        });
        yield* Effect.gen(function* () {
          const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
          yield* TestClock.adjust(0);
          const requests = yield* Ref.get(harness.statusRequests);
          yield* Deferred.succeed(
            requests.get(host.environmentId)!,
            onlineWithProtocol(ORCHESTRATION_PROTOCOL_VERSION - 1, "1.0.0"),
          );
          yield* discovery.refresh;
          const descriptor = Effect.map(
            SubscriptionRef.get(discovery.state),
            (state) =>
              Option.getOrThrow(state.environments.get(host.environmentId)!.status).descriptor!,
          );
          expect(orchestrationProtocolCompatibilityError(yield* descriptor)?.reason).toBe(
            "unsupported",
          );

          const upgraded = yield* Deferred.make<
            RelayEnvironmentStatusResponse,
            ManagedRelay.ManagedRelayClientError
          >();
          yield* Deferred.succeed(
            upgraded,
            onlineWithProtocol(ORCHESTRATION_PROTOCOL_VERSION, "2.0.0"),
          );
          yield* Ref.set(harness.statusRequests, new Map([[host.environmentId, upgraded]]));
          yield* harness.wake("application-active-long");
          yield* SubscriptionRef.changes(discovery.state).pipe(
            Stream.filter(
              (state) =>
                Option.getOrUndefined(state.environments.get(host.environmentId)!.status)
                  ?.descriptor?.serverVersion === "2.0.0",
            ),
            Stream.runHead,
          );

          expect(orchestrationProtocolCompatibilityError(yield* descriptor)).toBeNull();
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
  );

  it.effect("settles to a clean empty state when refreshed while signed out", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        yield* Ref.set(harness.clerkToken, null);
        yield* discovery.refresh;

        const state = yield* SubscriptionRef.get(discovery.state);
        expect(state.environments.size).toBe(0);
        expect(state.refreshing).toBe(false);
        expect(Option.isNone(state.error)).toBe(true);
        expect(
          RelayEnvironmentDiscovery.relayEnvironmentRegistration(
            state,
            environments[0]!.environmentId,
          ),
        ).toBe("unknown");
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("does not republish stale rows after sign-out invalidates an in-flight refresh", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        const refreshFiber = yield* Effect.forkChild(discovery.refresh);
        yield* SubscriptionRef.changes(discovery.state).pipe(
          Stream.filter((state) => state.environments.size === environments.length),
          Stream.runHead,
        );

        yield* Ref.set(harness.clerkToken, null);
        yield* harness.wake("credentials-changed");
        yield* SubscriptionRef.changes(discovery.state).pipe(
          Stream.filter((state) => state.environments.size === 0),
          Stream.runHead,
        );

        const requests = yield* Ref.get(harness.statusRequests);
        for (const environment of environments) {
          yield* Deferred.succeed(
            requests.get(environment.environmentId)!,
            status(environment, "online"),
          );
        }
        yield* Fiber.join(refreshFiber);
        yield* Effect.yieldNow;

        const signedOut = yield* SubscriptionRef.get(discovery.state);
        expect(signedOut.environments.size).toBe(0);
        expect(
          RelayEnvironmentDiscovery.relayEnvironmentRegistration(
            signedOut,
            environments[0]!.environmentId,
          ),
        ).toBe("unknown");
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  describe("window focus", () => {
    const settle = Effect.fn("RelayDiscoveryTest.settle")(function* (
      harness: Effect.Success<ReturnType<typeof makeHarness>>,
    ) {
      const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
      const requests = yield* Ref.get(harness.statusRequests);
      for (const environment of environments) {
        yield* Deferred.succeed(
          requests.get(environment.environmentId)!,
          status(environment, "online"),
        );
      }
      // Let the scoped wakeup subscription start before the first wakeup.
      yield* TestClock.adjust(0);
      yield* discovery.refresh;
      return discovery;
    });

    it.effect("answers a burst of focuses inside the cooldown with one check when it ends", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* Effect.gen(function* () {
          yield* settle(harness);
          expect(yield* Ref.get(harness.listCalls)).toBe(1);

          for (let index = 0; index < 10; index += 1) {
            yield* TestClock.adjust("2 seconds");
            yield* harness.wake("application-focused");
          }
          yield* TestClock.adjust("99 seconds");
          expect(yield* Ref.get(harness.listCalls)).toBe(1);

          yield* TestClock.adjust("1 second");
          yield* harness.awaitListCalls(2);
          yield* TestClock.adjust("180 seconds");
          expect(yield* Ref.get(harness.listCalls)).toBe(2);
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
    );

    it.effect("checks at once on activation, which also answers the focuses before it", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* Effect.gen(function* () {
          yield* settle(harness);
          yield* harness.wake("application-focused");
          yield* TestClock.adjust(0);
          yield* harness.wake("application-active");
          yield* harness.awaitListCalls(2);

          yield* TestClock.adjust("180 seconds");
          expect(yield* Ref.get(harness.listCalls)).toBe(2);
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
    );

    it.effect("checks at the end of the cooldown for a focus that came after the list reply", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* Effect.gen(function* () {
          yield* settle(harness);
          const held = yield* harness.holdStatuses;
          yield* harness.wake("application-active");
          yield* harness.awaitListCalls(2);

          yield* harness.wake("application-focused");
          yield* TestClock.adjust(0);
          for (const environment of environments) {
            yield* Deferred.succeed(
              held.get(environment.environmentId)!,
              status(environment, "online"),
            );
          }
          yield* TestClock.adjust("119 seconds");
          expect(yield* Ref.get(harness.listCalls)).toBe(2);

          yield* TestClock.adjust("1 second");
          yield* harness.awaitListCalls(3);
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
    );

    it.effect("checks again at once when the check a later focus waited on fails a status", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const host = environments[0]!;
        yield* Ref.set(harness.listedEnvironments, [host]);
        yield* Effect.gen(function* () {
          const discovery = yield* settle(harness);
          yield* TestClock.adjust("120 seconds");

          const held = yield* harness.holdStatuses;
          yield* harness.wake("application-focused");
          yield* harness.awaitListCalls(2);

          // A host linked elsewhere after the list reply, then the window is focused again.
          yield* Ref.set(harness.listedEnvironments, environments);
          yield* harness.wake("application-focused");
          yield* TestClock.adjust(0);

          const answered = yield* harness.holdStatuses;
          for (const environment of environments) {
            yield* Deferred.succeed(
              answered.get(environment.environmentId)!,
              status(environment, "online"),
            );
          }
          yield* Deferred.fail(
            held.get(host.environmentId)!,
            new ManagedRelay.ManagedRelayRequestFailedError({
              action: "get relay environment status",
              cause: new Error("Relay request failed."),
            }),
          );

          const relisted = yield* SubscriptionRef.changes(discovery.state).pipe(
            Stream.filter(
              (state) => state.environments.size === environments.length && !state.refreshing,
            ),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          );
          expect([...relisted.environments.values()].map((entry) => entry.availability)).toEqual([
            "online",
            "online",
          ]);
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
    );

    it.effect(
      "backs off offline status checks across routine focus checks and resets on explicit refresh",
      () =>
        Effect.gen(function* () {
          const harness = yield* makeHarness();
          const host = environments[0]!;
          yield* Ref.set(harness.listedEnvironments, [host]);
          yield* Effect.gen(function* () {
            const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
            const requests = yield* Ref.get(harness.statusRequests);
            yield* Deferred.succeed(requests.get(host.environmentId)!, status(host, "offline"));
            yield* TestClock.adjust(0);
            yield* discovery.refresh;
            expect(yield* Ref.get(harness.statusCalls)).toBe(1);

            // First offline backoff is 2m, so at +120s the second check runs and advances backoff to 4m.
            yield* TestClock.adjust("120 seconds");
            yield* harness.wake("application-focused");
            yield* harness.awaitListCalls(2);
            yield* TestClock.adjust(0);
            expect(yield* Ref.get(harness.statusCalls)).toBe(2);

            // At +240s (only 2m after the second offline check), the 4m backoff skips status polling.
            yield* TestClock.adjust("120 seconds");
            yield* harness.wake("application-focused");
            yield* harness.awaitListCalls(3);
            yield* TestClock.adjust(0);
            expect(yield* Ref.get(harness.statusCalls)).toBe(2);

            // At +360s (4m elapsed), status polling runs again.
            yield* TestClock.adjust("120 seconds");
            yield* harness.wake("application-focused");
            yield* harness.awaitListCalls(4);
            yield* TestClock.adjust(0);
            expect(yield* Ref.get(harness.statusCalls)).toBe(3);

            // An explicit refresh always probes offline hosts immediately.
            yield* discovery.refresh;
            expect(yield* Ref.get(harness.statusCalls)).toBe(4);
          }).pipe(Effect.provide(harness.layer), Effect.scoped);
        }),
    );

    it.effect(
      "skips redundant routine status polls only for live-connected environments already online",
      () =>
        Effect.gen(function* () {
          const harness = yield* makeHarness();
          const connectedState: SupervisorConnectionState = {
            desired: true,
            network: "online",
            phase: "connected",
            stage: null,
            attempt: 1,
            generation: 1,
            lastFailure: null,
            retryAt: null,
            refusedRouteIds: NO_REFUSED_ROUTES,
          };
          const registryLayer = Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
            state: (environmentId: EnvironmentId) =>
              Effect.succeed(
                environmentId === environments[0]!.environmentId
                  ? connectedState
                  : { ...connectedState, phase: "backoff" as const },
              ),
          } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
          yield* Effect.gen(function* () {
            const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
            const requests = yield* Ref.get(harness.statusRequests);
            // environments[0] is live-connected, but its initial relay status lookup failed ("error").
            yield* Deferred.fail(
              requests.get(environments[0]!.environmentId)!,
              new ManagedRelay.ManagedRelayRequestFailedError({
                action: "get relay environment status",
                cause: new Error("Temporary relay error"),
              }),
            );
            yield* Deferred.succeed(
              requests.get(environments[1]!.environmentId)!,
              status(environments[1]!, "online"),
            );
            yield* TestClock.adjust(0);
            yield* discovery.refresh;
            expect(yield* Ref.get(harness.statusCalls)).toBe(2);

            // Because environments[0] is in "error" (not "online"), focus must still refresh it so
            // it recovers to "online" and restores the 2-minute focus cooldown.
            const recovered = yield* harness.holdStatuses;
            yield* Deferred.succeed(
              recovered.get(environments[0]!.environmentId)!,
              status(environments[0]!, "online"),
            );
            yield* Deferred.succeed(
              recovered.get(environments[1]!.environmentId)!,
              status(environments[1]!, "online"),
            );
            yield* harness.wake("application-focused");
            yield* harness.awaitListCalls(2);
            yield* TestClock.adjust(0);
            expect(yield* Ref.get(harness.statusCalls)).toBe(4);

            // Once environments[0] is "online" and live-connected, routine focus skips polling it.
            yield* TestClock.adjust("120 seconds");
            yield* harness.wake("application-focused");
            yield* harness.awaitListCalls(3);
            yield* TestClock.adjust(0);
            expect(yield* Ref.get(harness.statusCalls)).toBe(5);
          }).pipe(Effect.provide(harness.layer.pipe(Layer.provide(registryLayer))), Effect.scoped);
        }),
    );
  });
});
