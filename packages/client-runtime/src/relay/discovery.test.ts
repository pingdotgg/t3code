import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import * as ClientCapabilities from "../platform/capabilities.ts";
import * as Connectivity from "../connection/connectivity.ts";
import {
  type ConnectionAttemptError,
  ConnectionBlockedError,
  ConnectionTransientError,
  type NetworkStatus,
} from "../connection/model.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import {
  type LinkedEnvironment,
  type LinkedEnvironmentIdentity,
  type LinkedMachine,
  LinkedEnvironments,
} from "../liveAgents.ts";
import * as RelayEnvironmentDiscovery from "./discovery.ts";

function machine(id: string, online = true): LinkedEnvironment {
  return {
    identity: {} as LinkedEnvironmentIdentity,
    environmentId: EnvironmentId.make(id),
    label: `Machine ${id}`,
    endpoint: {
      httpBaseUrl: `https://${id}.example.test`,
      wsBaseUrl: `wss://${id}.example.test`,
      providerKind: "cloudflare_tunnel",
    },
    linkedAt: null,
    status: { online, descriptor: null, reportedAt: "2026-06-01T00:00:00.000Z" },
  };
}

const one = machine("one");
const two = machine("two");

const makeHarness = Effect.fn("RelayDiscoveryTest.makeHarness")(function* () {
  const networkStatus = yield* SubscriptionRef.make<NetworkStatus>("online");
  const account = yield* Ref.make<string | null>("account-1");
  const list = yield* SubscriptionRef.make<ReadonlyArray<LinkedMachine>>([]);
  const watchFailure = yield* Ref.make<ConnectionAttemptError | null>(null);
  // Failing an open list is a dropped socket.
  const drops = yield* Queue.unbounded<ConnectionAttemptError>();
  const activeWatches = yield* Ref.make(0);
  const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();

  const linked = LinkedEnvironments.of({
    watch: Stream.unwrap(
      Effect.gen(function* () {
        const failure = yield* Ref.get(watchFailure);
        if (failure) return Stream.fail(failure);
        yield* Ref.update(activeWatches, (count) => count + 1);
        return SubscriptionRef.changes(list).pipe(
          Stream.merge(Stream.fromQueue(drops).pipe(Stream.flatMap((error) => Stream.fail(error)))),
          Stream.ensuring(Ref.update(activeWatches, (count) => count - 1)),
        );
      }),
    ),
    link: () => Effect.die("unused"),
    unlink: () => Effect.die("unused"),
    connect: () => Effect.die("unused"),
  });

  const layer = RelayEnvironmentDiscovery.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(LinkedEnvironments, linked),
        Layer.succeed(
          ClientCapabilities.CloudSession,
          ClientCapabilities.CloudSession.of({
            identity: Ref.get(account).pipe(
              Effect.map((accountId) =>
                accountId === null ? Option.none() : Option.some({ accountId }),
              ),
            ),
          }),
        ),
        Layer.succeed(
          Connectivity.Connectivity,
          Connectivity.Connectivity.of({
            status: SubscriptionRef.get(networkStatus),
            changes: SubscriptionRef.changes(networkStatus),
          }),
        ),
        Layer.succeed(
          ConnectionWakeups.ConnectionWakeups,
          ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.fromQueue(wakeups) }),
        ),
      ),
    ),
  );

  return {
    layer,
    list,
    account,
    networkStatus,
    watchFailure,
    drop: (error: ConnectionAttemptError) => Queue.offer(drops, error),
    activeWatches,
    credentialsChanged: Queue.offer(wakeups, "credentials-changed"),
    applicationActive: Queue.offer(wakeups, "application-active"),
    wake: (reason: ConnectionWakeups.ConnectionWakeup) => Queue.offer(wakeups, reason),
  };
});

const awaitState = (
  predicate: (state: RelayEnvironmentDiscovery.RelayEnvironmentDiscoveryState) => boolean,
) =>
  RelayEnvironmentDiscovery.RelayEnvironmentDiscovery.pipe(
    Effect.flatMap((discovery) =>
      SubscriptionRef.changes(discovery.state).pipe(
        Stream.filter(predicate),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      ),
    ),
  );

const availability = (
  state: RelayEnvironmentDiscovery.RelayEnvironmentDiscoveryState,
  environment: LinkedEnvironment,
) => {
  const listed = state.environments.get(environment.environmentId);
  return listed ? (listed.status?.online ? "online" : "offline") : undefined;
};

describe("RelayEnvironmentDiscovery", () => {
  it.effect("lists the account's machines live, reachable as each one reports", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        yield* awaitState((state) => !state.refreshing);
        yield* SubscriptionRef.set(harness.list, [one]);
        yield* awaitState((state) => availability(state, one) === "online");

        yield* SubscriptionRef.set(harness.list, [one, machine("two", false)]);
        const offline = yield* awaitState((value) => availability(value, two) === "offline");
        expect(availability(offline, one)).toBe("online");

        // Its connector came up.
        yield* SubscriptionRef.set(harness.list, [one, two]);
        yield* awaitState((value) => availability(value, two) === "online");

        // Remote access off: still linked, but nothing to connect to.
        yield* SubscriptionRef.set(harness.list, [{ ...one, endpoint: null }, two]);
        const unreachable = yield* awaitState((value) => value.environments.size === 1);
        expect(unreachable.environments.has(one.environmentId)).toBe(false);
        expect(unreachable.machines.map((entry) => entry.environmentId)).toEqual(["one", "two"]);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("knows a machine is unlinked only once the account's list lands", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* SubscriptionRef.set(harness.list, [{ ...one, endpoint: null }]);
      const state = yield* awaitState((value) => value.listed).pipe(Effect.provide(harness.layer));
      expect(
        RelayEnvironmentDiscovery.relayEnvironmentRegistration(
          RelayEnvironmentDiscovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
          "two",
        ),
      ).toBe("unknown");
      expect(RelayEnvironmentDiscovery.relayEnvironmentRegistration(state, "one")).toBe(
        "registered",
      );
      expect(RelayEnvironmentDiscovery.relayEnvironmentRegistration(state, "two")).toBe(
        "unregistered",
      );
    }),
  );

  it.effect("shows a machine that never reported as offline", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* SubscriptionRef.set(harness.list, [{ ...one, status: null }]);
      yield* awaitState((state) => availability(state, one) === "offline").pipe(
        Effect.provide(harness.layer),
      );
    }),
  );

  it.effect("shows a list failure and reconnects on its own", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Ref.set(
        harness.watchFailure,
        new ConnectionTransientError({ reason: "relay-unavailable", detail: "Unreachable." }),
      );
      yield* SubscriptionRef.set(harness.list, [one]);
      yield* Effect.gen(function* () {
        const failed = yield* awaitState((state) => Option.isSome(state.error));
        expect(failed.refreshing).toBe(false);
        expect(Option.getOrThrow(failed.error).message).toBe("Unreachable.");

        yield* Ref.set(harness.watchFailure, null);
        yield* TestClock.adjust("5 seconds");
        const recovered = yield* awaitState((state) => state.environments.size === 1);
        expect(Option.isNone(recovered.error)).toBe(true);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("waits for new credentials instead of retrying a blocked list", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Ref.set(
        harness.watchFailure,
        new ConnectionBlockedError({ reason: "authentication", detail: "Sign in first." }),
      );
      yield* SubscriptionRef.set(harness.list, [one]);
      yield* Effect.gen(function* () {
        yield* awaitState((state) => Option.isSome(state.error));
        yield* Ref.set(harness.watchFailure, null);
        yield* TestClock.adjust("5 minutes");
        const blocked = yield* awaitState(() => true);
        expect(Option.getOrThrow(blocked.error).message).toBe("Sign in first.");
        expect(blocked.environments.size).toBe(0);

        yield* harness.credentialsChanged;
        yield* awaitState((state) => state.environments.size === 1 && Option.isNone(state.error));
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("refresh reconnects a failed list without waiting", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Ref.set(
        harness.watchFailure,
        new ConnectionTransientError({ reason: "relay-unavailable", detail: "Unreachable." }),
      );
      yield* SubscriptionRef.set(harness.list, [one]);
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        yield* awaitState((state) => Option.isSome(state.error));
        yield* Ref.set(harness.watchFailure, null);
        yield* discovery.refresh;
        yield* awaitState((state) => state.environments.size === 1 && Option.isNone(state.error));
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("keeps rows through a dropped list and reconnects when the app returns", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* SubscriptionRef.set(harness.list, [one]);
      yield* Effect.gen(function* () {
        yield* awaitState((state) => availability(state, one) === "online");

        const unreachable = new ConnectionTransientError({
          reason: "relay-unavailable",
          detail: "Unreachable.",
        });
        yield* Ref.set(harness.watchFailure, unreachable);
        yield* harness.drop(unreachable);
        const dropped = yield* awaitState((state) => Option.isSome(state.error));
        expect(availability(dropped, one)).toBe("online");
        expect(dropped.machines).toEqual([one]);

        // The backoff has not elapsed; returning to the app reconnects now.
        yield* Ref.set(harness.watchFailure, null);
        yield* harness.applicationActive;
        const recovered = yield* awaitState((state) => Option.isNone(state.error));
        expect(availability(recovered, one)).toBe("online");

        // Another account never sees the first one's machines, even while its
        // own list is failing.
        yield* Ref.set(harness.watchFailure, unreachable);
        yield* Ref.set(harness.account, "account-2");
        yield* harness.credentialsChanged;
        const switched = yield* awaitState(
          (state) => state.account === "account-2" && Option.isSome(state.error),
        );
        expect(switched.machines).toEqual([]);
        expect(switched.environments.size).toBe(0);

        yield* Ref.set(harness.watchFailure, null);
        yield* harness.applicationActive;
        yield* awaitState(
          (state) => state.account === "account-2" && availability(state, one) === "online",
        );
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect.each(["application-active", "application-active-long", "application-focused"] as const)(
    "replaces a failed list when the app returns to the foreground (%s)",
    (reason) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* SubscriptionRef.set(harness.list, [one]);
        yield* Effect.gen(function* () {
          yield* awaitState((state) => availability(state, one) === "online");
          const unreachable = new ConnectionTransientError({
            reason: "relay-unavailable",
            detail: "Unreachable.",
          });
          yield* Ref.set(harness.watchFailure, unreachable);
          yield* harness.drop(unreachable);
          yield* awaitState((state) => Option.isSome(state.error));

          yield* Ref.set(harness.watchFailure, null);
          yield* harness.wake(reason);
          yield* awaitState((state) => Option.isNone(state.error));
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("clears the list and closes the live connection on sign-out", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* SubscriptionRef.set(harness.list, [one]);
      yield* Effect.gen(function* () {
        yield* awaitState((state) => availability(state, one) === "online");
        expect(yield* Ref.get(harness.activeWatches)).toBe(1);

        yield* Ref.set(harness.account, null);
        yield* harness.credentialsChanged;
        const signedOut = yield* awaitState((state) => state.environments.size === 0);
        expect(signedOut.refreshing).toBe(false);
        expect(Option.isNone(signedOut.error)).toBe(true);
        expect(yield* Ref.get(harness.activeWatches)).toBe(0);

        yield* Ref.set(harness.account, "account-1");
        yield* harness.credentialsChanged;
        yield* awaitState((state) => availability(state, one) === "online");
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("keeps rows while offline", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* SubscriptionRef.set(harness.list, [one]);
      yield* Effect.gen(function* () {
        yield* awaitState((state) => availability(state, one) === "online");

        yield* SubscriptionRef.set(harness.networkStatus, "offline");
        const offline = yield* awaitState((state) => state.offline);
        expect(offline.environments.size).toBe(1);

        yield* SubscriptionRef.set(harness.networkStatus, "online");
        const online = yield* awaitState((state) => !state.offline);
        expect(availability(online, one)).toBe("online");
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});
