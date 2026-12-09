import { EnvironmentId, ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts";
import {
  RelayEnvironmentConnectScope,
  RelayEnvironmentStatusScope,
  type RelayClientEnvironmentRecord,
  type RelayEnvironmentStatusResponse,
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
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import * as ManagedRelay from "./managedRelay.ts";
import * as RpcHttp from "../rpc/http.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import { orchestrationProtocolCompatibilityError } from "../connection/compatibility.ts";
import * as Connectivity from "../connection/connectivity.ts";
import { ConnectionBlockedError, type NetworkStatus } from "../connection/model.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import * as RelayEnvironmentDiscovery from "./discovery.ts";
import { createManagedRelayQueryManager } from "./managedRelayState.ts";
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

/** The real relay client over a scripted `fetch`, as `managedRelay.test.ts` builds it. */
const layerRealRelay = (fetchFn: typeof globalThis.fetch) =>
  ManagedRelay.layer({ relayUrl: "https://relay.example.test", clientId: "t3-web" }).pipe(
    Layer.provide(
      Layer.succeed(
        ManagedRelay.ManagedRelayDpopSigner,
        ManagedRelay.ManagedRelayDpopSigner.of({
          thumbprint: Effect.succeed("client-thumbprint"),
          createProof: (input: ManagedRelay.ManagedRelayDpopProofInput) =>
            Effect.succeed(`proof:${input.url}`),
        }),
      ),
    ),
    Layer.provide(RpcHttp.layerRemoteHttpClient(fetchFn)),
  );

/**
 * A scripted relay: the token exchange numbered `holdExchange` waits for `release`, and the first
 * status request can be rejected as a bad token, which makes the client exchange again and retry.
 */
const scriptedRelay = (host: RelayClientEnvironmentRecord) => {
  const script = {
    holdExchange: 0,
    exchanges: 0,
    held: Promise.withResolvers<void>(),
    release: Promise.withResolvers<void>(),
    rejectFirstStatus: false,
    statusRequests: 0,
  };
  const token = () =>
    Response.json({
      access_token: "relay-token",
      issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
      token_type: "DPoP",
      expires_in: 1_800,
      scope: `${RelayEnvironmentStatusScope} ${RelayEnvironmentConnectScope}`,
    });
  const fetchFn = ((input) => {
    const url = String(input);
    if (url.endsWith("/v1/client/dpop-token")) {
      script.exchanges += 1;
      if (script.exchanges !== script.holdExchange) return Promise.resolve(token());
      script.held.resolve();
      return script.release.promise.then(token);
    }
    if (url.endsWith(`/v1/environments/${host.environmentId}/status`)) {
      script.statusRequests += 1;
      if (script.rejectFirstStatus && script.statusRequests === 1) {
        return Promise.resolve(
          Response.json(
            {
              _tag: "RelayAuthInvalidError",
              code: "auth_invalid",
              reason: "invalid_bearer",
              traceId: "trace-1",
            },
            { status: 401 },
          ),
        );
      }
      return Promise.resolve(Response.json(status(host, "online")));
    }
    return Promise.reject(new Error(`Unexpected request: ${url}`));
  }) satisfies typeof globalThis.fetch;
  return { script, fetchFn };
};

interface Gate {
  readonly entered: Deferred.Deferred<void>;
  readonly release: Deferred.Deferred<void>;
}

const makeGate = Effect.all({ entered: Deferred.make<void>(), release: Deferred.make<void>() });

const passGate = (gate: Ref.Ref<Gate | null>) =>
  Ref.getAndSet(gate, null).pipe(
    Effect.flatMap((held) =>
      held === null
        ? Effect.void
        : Deferred.succeed(held.entered, undefined).pipe(
            Effect.andThen(Deferred.await(held.release)),
          ),
    ),
  );

const makeHarness = Effect.fn("RelayDiscoveryTest.makeHarness")(function* (options?: {
  /** A real relay client's status call, in place of the scripted one. */
  readonly getEnvironmentStatus?: ManagedRelay.ManagedRelayClient["Service"]["getEnvironmentStatus"];
}) {
  const networkStatus = yield* SubscriptionRef.make<NetworkStatus>("online");
  const listCalls = yield* Ref.make(0);
  const statusCalls = yield* Ref.make(0);
  const listedEnvironments =
    yield* Ref.make<ReadonlyArray<RelayClientEnvironmentRecord>>(environments);
  const listFailure = yield* Ref.make<ManagedRelay.ManagedRelayClientError | null>(null);
  const secondListCall = yield* Deferred.make<void>();
  // Holds the next list request after it read the account's rows, until `release` completes.
  const listGate = yield* Ref.make<Gate | null>(null);
  // Holds the next token read, which comes before a list request goes out.
  const tokenGate = yield* Ref.make<Gate | null>(null);
  const clerkToken = yield* Ref.make<string | null>("clerk-token");
  const accountId = yield* Ref.make("account-1");
  // The signed-in account's token reader answers null, as during a Clerk session refresh.
  const tokenBlocked = yield* Ref.make(false);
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
        const listed = yield* Ref.get(listedEnvironments);
        yield* passGate(listGate);
        const failure = yield* Ref.get(listFailure);
        if (failure) {
          return yield* failure;
        }
        return listed;
      }),
    getEnvironmentStatus:
      options?.getEnvironmentStatus ??
      (({ environmentId }) =>
        Ref.update(statusCalls, (current) => current + 1).pipe(
          Effect.andThen(Ref.get(statusRequests)),
          Effect.flatMap((requests) => Deferred.await(requests.get(environmentId)!)),
        )),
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
            identity: Effect.all([Ref.get(clerkToken), Ref.get(accountId)]).pipe(
              Effect.map(([token, account]) =>
                token === null ? Option.none() : Option.some({ accountId: account }),
              ),
            ),
            clerkToken: passGate(tokenGate).pipe(
              Effect.andThen(Effect.all([Ref.get(clerkToken), Ref.get(tokenBlocked)])),
              Effect.map(([token, blocked]) => (blocked ? null : token)),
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
    client,
    accountId,
    tokenBlocked,
    listGate,
    tokenGate,
    listCalls,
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
  it("offers to add only unsaved rows the relay can dial", () => {
    const row = (
      environmentId: string,
      providerKind: RelayClientEnvironmentRecord["endpoint"]["providerKind"],
    ): RelayEnvironmentDiscovery.RelayDiscoveredEnvironment => ({
      environment: {
        environmentId: EnvironmentId.make(environmentId),
        label: environmentId,
        endpoint: {
          httpBaseUrl: `https://${environmentId}.example.test`,
          wsBaseUrl: `wss://${environmentId}.example.test`,
          providerKind,
        },
        linkedAt: "2026-06-01T00:00:00.000Z",
      },
      availability: "online",
      status: Option.none(),
      error: Option.none(),
    });
    const rows = (["manual", "t3_relay", "cloudflare_tunnel"] as const).flatMap((providerKind) =>
      ["saved", "unsaved"].map((saved) => row(`${saved}-${providerKind}`, providerKind)),
    );
    const addable = RelayEnvironmentDiscovery.addableRelayEnvironments(
      new Map(rows.map((entry) => [entry.environment.environmentId, entry])),
      (environmentId) => environmentId.startsWith("saved-"),
    );
    expect(addable.map(({ environment }) => environment.environmentId)).toEqual([
      "unsaved-cloudflare_tunnel",
    ]);
  });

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
        yield* Deferred.succeed(
          requests.get(environments[1]!.environmentId)!,
          status(environments[1]!, "online"),
        );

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

  it.effect("keeps the last good rows when a refresh fails or runs offline", () =>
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
        const listed = yield* SubscriptionRef.get(discovery.state);
        const records = Option.getOrThrow(listed.membership).records;
        const missing = "environment-missing";
        expect(RelayEnvironmentDiscovery.relayEnvironmentRegistration(listed, missing)).toBe(
          "unregistered",
        );

        yield* Ref.set(
          harness.listFailure,
          new ManagedRelay.ManagedRelayRequestFailedError({
            action: "list relay-managed environments",
            cause: new Error("Relay request failed."),
          }),
        );
        yield* discovery.refresh;
        const failed = yield* SubscriptionRef.get(discovery.state);
        expect(failed.environments).toEqual(listed.environments);
        expect(Option.getOrThrow(failed.membership)).toMatchObject({ records, fresh: false });
        expect(Option.isSome(failed.error)).toBe(true);
        expect(
          RelayEnvironmentDiscovery.relayEnvironmentRegistration(
            failed,
            environments[0]!.environmentId,
          ),
        ).toBe("registered");
        expect(RelayEnvironmentDiscovery.relayEnvironmentRegistration(failed, missing)).toBe(
          "unknown",
        );

        yield* Ref.set(harness.listFailure, null);
        yield* discovery.refresh;
        expect(
          Option.getOrThrow((yield* SubscriptionRef.get(discovery.state)).membership).fresh,
        ).toBe(true);
        yield* SubscriptionRef.set(harness.networkStatus, "offline");
        yield* discovery.refresh;
        const offline = yield* SubscriptionRef.get(discovery.state);
        expect(offline.environments.size).toBe(environments.length);
        expect(Option.getOrThrow(offline.membership).fresh).toBe(false);
        expect(RelayEnvironmentDiscovery.relayEnvironmentRegistration(offline, missing)).toBe(
          "unknown",
        );
        expect(yield* Ref.get(harness.listCalls)).toBe(3);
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
            Stream.filter((state) => Option.isSome(state.membership) && !state.refreshing),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          );
          expect([...signedIn.environments.keys()]).toEqual([environments[0]!.environmentId]);

          yield* Ref.set(harness.listedEnvironments, environments);
          const foreground = yield* SubscriptionRef.changes(discovery.state).pipe(
            Stream.takeUntil(
              (state) =>
                state.environments.size === environments.length &&
                [...state.environments.values()].every((entry) => entry.availability === "online"),
            ),
            Stream.runCollect,
            Effect.forkChild({ startImmediately: true }),
          );
          yield* harness.wake(reason);
          const states = yield* Fiber.join(foreground);
          const relisted = states.at(-1)!;
          expect([...relisted.environments.keys()]).toEqual(
            environments.map((environment) => environment.environmentId),
          );
          // Loaded rows stay on screen: a background check never shows a refreshing state.
          expect(states.some((state) => state.refreshing)).toBe(false);
          // The foreground check lists once, even though the registrations changed.
          expect(yield* Ref.get(harness.listCalls)).toBe(2);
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

        const after = yield* SubscriptionRef.changes(discovery.state).pipe(
          Stream.filter((state) => Option.getOrUndefined(state.membership)?.fresh === false),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(after.environments).toEqual(settled.environments);
        expect(Option.getOrThrow(after.membership).fresh).toBe(false);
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
        expect(Option.isNone(signedOut.membership)).toBe(true);
        expect(
          RelayEnvironmentDiscovery.relayEnvironmentRegistration(
            signedOut,
            environments[0]!.environmentId,
          ),
        ).toBe("unknown");
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );
  it.effect("health-checks only relay-connectable rows that are switched on", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const [off, on] = environments;
      const activityOnly = {
        environmentId: EnvironmentId.make("environment-activity-only"),
        label: "Activity only",
        endpoint: {
          httpBaseUrl: "https://activity.example.test",
          wsBaseUrl: "wss://activity.example.test",
          providerKind: "manual",
        },
        linkedAt: "2026-06-01T00:00:00.000Z",
      } satisfies RelayClientEnvironmentRecord;
      yield* Ref.set(harness.listedEnvironments, [...environments, activityOnly]);
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        const atoms = createRelayEnvironmentDiscoveryAtoms(
          Atom.runtime(
            Layer.succeed(RelayEnvironmentDiscovery.RelayEnvironmentDiscovery, discovery),
          ),
        );
        const registry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
        const requests = yield* Ref.get(harness.statusRequests);
        for (const environment of environments) {
          yield* Deferred.succeed(
            requests.get(environment.environmentId)!,
            status(environment, "online"),
          );
        }
        yield* discovery.setSwitchedOff(new Set([off!.environmentId]));
        // Let the scoped connectivity and wakeup subscriptions start before the first refresh.
        yield* Effect.yieldNow;

        yield* discovery.refresh;
        yield* harness.wake("application-active");
        yield* SubscriptionRef.changes(discovery.state).pipe(
          Stream.filter((state) => state.listing === 2 && !state.refreshing),
          Stream.runHead,
        );
        yield* atoms.refreshAfterMutation.run(registry, undefined);

        const checked = yield* SubscriptionRef.get(discovery.state);
        expect(yield* Ref.get(harness.listCalls)).toBe(3);
        // Initial, foreground and post-mutation refreshes each check only the switched-on host.
        expect(yield* Ref.get(harness.statusCalls)).toBe(3);
        expect(checked.environments.get(on!.environmentId)?.availability).toBe("online");
        for (const unchecked of [off!, activityOnly]) {
          expect(checked.environments.get(unchecked.environmentId)).toMatchObject({
            environment: unchecked,
            availability: "unchecked",
          });
          expect(
            RelayEnvironmentDiscovery.relayEnvironmentRegistration(
              checked,
              unchecked.environmentId,
            ),
          ).toBe("registered");
        }

        yield* discovery.setSwitchedOff(new Set());
        const switchedOn = yield* SubscriptionRef.changes(discovery.state).pipe(
          Stream.filter(
            (state) => state.environments.get(off!.environmentId)?.availability === "online",
          ),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(yield* Ref.get(harness.listCalls)).toBe(3);
        expect(yield* Ref.get(harness.statusCalls)).toBe(4);
        expect(switchedOn.environments.get(activityOnly.environmentId)?.availability).toBe(
          "unchecked",
        );
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect(
    "a same-id listing replaces the row's endpoint and label, also when its check fails",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const host = environments[0]!;
        const moved = {
          ...host,
          label: "Environment One relinked",
          endpoint: {
            httpBaseUrl: "https://moved.example.test",
            wsBaseUrl: "wss://moved.example.test",
            providerKind: "cloudflare_tunnel",
          },
        } satisfies RelayClientEnvironmentRecord;
        yield* Ref.set(harness.listedEnvironments, [host]);
        yield* Effect.gen(function* () {
          const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
          const requests = yield* Ref.get(harness.statusRequests);
          yield* Deferred.succeed(requests.get(host.environmentId)!, {
            ...status(host, "online"),
            descriptor: {
              environmentId: host.environmentId,
              label: "Name the host reports",
              platform: { os: "linux", arch: "x64" },
              serverVersion: "1.0.0",
              orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
              capabilities: { repositoryIdentity: true },
            },
          });
          yield* discovery.refresh;
          expect(
            (yield* SubscriptionRef.get(discovery.state)).environments.get(host.environmentId)
              ?.environment.label,
          ).toBe("Name the host reports");

          const failing = yield* Deferred.make<
            RelayEnvironmentStatusResponse,
            ManagedRelay.ManagedRelayClientError
          >();
          yield* Deferred.fail(
            failing,
            new ManagedRelay.ManagedRelayRequestFailedError({
              action: "get relay environment status",
              cause: new Error("Relay request failed."),
            }),
          );
          yield* Ref.set(harness.statusRequests, new Map([[host.environmentId, failing]]));
          yield* Ref.set(harness.listedEnvironments, [moved]);
          yield* discovery.refresh;

          const relisted = yield* SubscriptionRef.get(discovery.state);
          expect(relisted.environments.get(host.environmentId)).toMatchObject({
            environment: moved,
            availability: "error",
            status: Option.none(),
          });
          expect(Option.getOrThrow(relisted.membership).records).toEqual([moved]);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "an account change drops the old account's rows, and its late listing cannot return",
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
          yield* Effect.yieldNow;
          yield* discovery.refresh;

          const gate = yield* makeGate;
          yield* Ref.set(harness.listGate, gate);
          const late = yield* Effect.forkChild(discovery.refresh, { startImmediately: true });
          yield* Deferred.await(gate.entered);
          yield* Ref.set(harness.accountId, "account-2");
          yield* harness.wake("credentials-changed");
          yield* SubscriptionRef.changes(discovery.state).pipe(
            Stream.filter((state) => Option.isNone(state.membership)),
            Stream.runHead,
          );
          yield* Ref.set(harness.listedEnvironments, [environments[1]!]);
          const afterChange = yield* SubscriptionRef.changes(discovery.state).pipe(
            Stream.takeUntil((state) => Option.isSome(state.membership) && !state.refreshing),
            Stream.runCollect,
            Effect.forkChild({ startImmediately: true }),
          );
          yield* Deferred.succeed(gate.release, undefined);
          yield* Fiber.join(late);

          const states = yield* Fiber.join(afterChange);
          expect(
            states.some((state) => state.environments.has(environments[0]!.environmentId)),
          ).toBe(false);
          const settled = states.at(-1)!;
          expect(Option.getOrThrow(settled.membership).accountId).toBe("account-2");
          expect([...settled.environments.keys()]).toEqual([environments[1]!.environmentId]);
          expect(
            RelayEnvironmentDiscovery.relayEnvironmentRegistration(
              settled,
              environments[0]!.environmentId,
            ),
          ).toBe("unregistered");
          expect(yield* Ref.get(harness.listCalls)).toBe(3);
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
  );

  it.effect(
    "the account's environment list reads discovery, and requests made together list once",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* Effect.gen(function* () {
          const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
          const atoms = createRelayEnvironmentDiscoveryAtoms(
            Atom.runtime(
              Layer.succeed(RelayEnvironmentDiscovery.RelayEnvironmentDiscovery, discovery),
            ),
          );
          const queries = createManagedRelayQueryManager(
            Atom.runtime(Layer.succeed(ManagedRelay.ManagedRelayClient, harness.client)),
            { membership: atoms },
          );
          const registry = AtomRegistry.make();
          yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
          const requests = yield* Ref.get(harness.statusRequests);
          for (const environment of environments) {
            yield* Deferred.succeed(
              requests.get(environment.environmentId)!,
              status(environment, "online"),
            );
          }
          const environmentsAtom = queries.environmentsAtom("account-1");
          yield* Effect.yieldNow;

          const tokenGate = yield* makeGate;
          yield* Ref.set(harness.tokenGate, tokenGate);
          const first = yield* Effect.forkChild(discovery.refresh, { startImmediately: true });
          yield* Deferred.await(tokenGate.entered);
          const second = yield* Effect.forkChild(discovery.refresh, { startImmediately: true });
          yield* Deferred.succeed(tokenGate.release, undefined);
          yield* Fiber.joinAll([first, second]);
          expect(yield* Ref.get(harness.listCalls)).toBe(1);

          const listed = yield* AtomRegistry.toStream(registry, environmentsAtom).pipe(
            Stream.filter((result) => result._tag === "Success"),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          );
          const state = yield* SubscriptionRef.get(discovery.state);
          expect(AsyncResult.getOrThrow(listed)).toBe(Option.getOrThrow(state.membership).records);
          // Health changes leave the list as it was.
          yield* discovery.setSwitchedOff(new Set([environments[0]!.environmentId]));
          expect(registry.get(environmentsAtom)).toBe(listed);

          queries.refreshEnvironments(registry, "account-1");
          yield* SubscriptionRef.changes(discovery.state).pipe(
            Stream.filter((current) => current.listing === 2 && !current.refreshing),
            Stream.runHead,
          );
          expect(yield* Ref.get(harness.listCalls)).toBe(2);
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
  );
  it.effect(
    "opening a screen with the account list lists again only when it is missing or old",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const staleTimeMs = 15_000;
        yield* Effect.gen(function* () {
          const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
          const atoms = createRelayEnvironmentDiscoveryAtoms(
            Atom.runtime(
              Layer.succeed(RelayEnvironmentDiscovery.RelayEnvironmentDiscovery, discovery),
            ),
          );
          // Counts the checks asked for, which should be one per screen opened.
          let checks = 0;
          const queries = createManagedRelayQueryManager(
            Atom.runtime(Layer.succeed(ManagedRelay.ManagedRelayClient, harness.client)),
            {
              membership: {
                ...atoms,
                revalidate: {
                  ...atoms.revalidate,
                  run: (registry, maxAgeMs) => {
                    checks += 1;
                    return atoms.revalidate.run(registry, maxAgeMs);
                  },
                },
              },
              staleTimeMs,
            },
          );
          const requests = yield* Ref.get(harness.statusRequests);
          for (const environment of environments) {
            yield* Deferred.succeed(
              requests.get(environment.environmentId)!,
              status(environment, "online"),
            );
          }
          // Another screen, such as the tunnel meter, keeps the list shown throughout.
          const registry = AtomRegistry.make();
          yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
          registry.mount(queries.environmentsAtom("account-1"));
          // Opening a screen asks for a check; waiting joins it while it still runs.
          const open = Effect.sync(() => queries.revalidateEnvironments(registry)).pipe(
            Effect.andThen(atoms.revalidate.run(registry, staleTimeMs)),
          );
          const listed = (listing: number) =>
            SubscriptionRef.changes(discovery.state).pipe(
              Stream.filter(
                (state) =>
                  Option.getOrUndefined(state.membership)?.listing === listing && !state.refreshing,
              ),
              Stream.runHead,
            );
          yield* Effect.yieldNow;
          expect(checks).toBe(0);

          yield* open;
          yield* listed(1);
          yield* open;
          expect(yield* Ref.get(harness.listCalls)).toBe(1);

          const gate = yield* makeGate;
          yield* Ref.set(harness.listGate, gate);
          const refreshing = yield* Effect.forkChild(discovery.refresh, {
            startImmediately: true,
          });
          yield* Deferred.await(gate.entered);
          yield* TestClock.adjust(staleTimeMs);
          yield* open;
          yield* Deferred.succeed(gate.release, undefined);
          yield* Fiber.join(refreshing);
          expect(yield* Ref.get(harness.listCalls)).toBe(2);

          yield* TestClock.adjust(staleTimeMs);
          yield* open;
          yield* listed(3);
          expect(yield* Ref.get(harness.listCalls)).toBe(3);
          expect(checks).toBe(4);
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
  );

  it.effect("a row switched off again while its token is read gets no check", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const host = environments[0]!;
      yield* Ref.set(harness.listedEnvironments, [host]);
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        const requests = yield* Ref.get(harness.statusRequests);
        yield* Deferred.succeed(requests.get(host.environmentId)!, status(host, "online"));
        yield* discovery.setSwitchedOff(new Set([host.environmentId]));
        yield* Effect.yieldNow;
        yield* discovery.refresh;

        const gate = yield* makeGate;
        yield* Ref.set(harness.tokenGate, gate);
        yield* discovery.setSwitchedOff(new Set());
        yield* Deferred.await(gate.entered);
        yield* discovery.setSwitchedOff(new Set([host.environmentId]));
        yield* Deferred.succeed(gate.release, undefined);
        // Runs after the switched-on check, which holds the same lock.
        yield* discovery.refresh;

        expect(yield* Ref.get(harness.statusCalls)).toBe(0);
        expect(
          (yield* SubscriptionRef.get(discovery.state)).environments.get(host.environmentId)
            ?.availability,
        ).toBe("unchecked");
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("an explicit request riding on a background listing shows its failure", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const failure = new ManagedRelay.ManagedRelayRequestFailedError({
        action: "list relay-managed environments",
        cause: new Error("Relay request failed."),
      });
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
        const collectUntilFailed = SubscriptionRef.changes(discovery.state).pipe(
          Stream.takeUntil(
            (state) =>
              !state.refreshing && Option.getOrUndefined(state.membership)?.fresh === false,
          ),
          Stream.runCollect,
          Effect.forkChild({ startImmediately: true }),
        );

        // A refresh asked for while a background check reads its token shares its list request.
        const tokenGate = yield* makeGate;
        yield* Ref.set(harness.tokenGate, tokenGate);
        yield* harness.wake("application-active");
        yield* Deferred.await(tokenGate.entered);
        const states = yield* collectUntilFailed;
        const explicit = yield* Effect.forkChild(discovery.refresh, { startImmediately: true });
        yield* Ref.set(harness.listFailure, failure);
        yield* Deferred.succeed(tokenGate.release, undefined);
        yield* Fiber.join(explicit);
        const shown = yield* Fiber.join(states);
        expect(shown.some((state) => state.refreshing)).toBe(true);
        expect(Option.isSome(shown.at(-1)!.error)).toBe(true);
        expect(yield* Ref.get(harness.listCalls)).toBe(2);

        // Opening the list while a background list request is out joins it.
        yield* Ref.set(harness.listFailure, null);
        yield* discovery.refresh;
        expect(Option.isNone((yield* SubscriptionRef.get(discovery.state)).error)).toBe(true);
        const listGate = yield* makeGate;
        yield* Ref.set(harness.listGate, listGate);
        yield* harness.wake("application-active");
        yield* Deferred.await(listGate.entered);
        yield* Ref.set(harness.listFailure, failure);
        const joined = yield* Effect.forkChild(discovery.revalidate(0), {
          startImmediately: true,
        });
        yield* Deferred.succeed(listGate.release, undefined);
        yield* Fiber.join(joined);
        expect(Option.isSome((yield* SubscriptionRef.get(discovery.state)).error)).toBe(true);
        expect(yield* Ref.get(harness.listCalls)).toBe(4);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("a failed check keeps the incompatible answer it had for that endpoint", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const host = environments[0]!;
      yield* Ref.set(harness.listedEnvironments, [host]);
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        const requests = yield* Ref.get(harness.statusRequests);
        yield* Deferred.succeed(requests.get(host.environmentId)!, {
          ...status(host, "online"),
          descriptor: {
            environmentId: host.environmentId,
            label: host.label,
            platform: { os: "linux", arch: "x64" },
            serverVersion: "1.0.0",
            orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION - 1,
            capabilities: { repositoryIdentity: true },
          },
        });
        yield* Effect.yieldNow;
        yield* discovery.refresh;

        const failing = yield* Deferred.make<
          RelayEnvironmentStatusResponse,
          ManagedRelay.ManagedRelayClientError
        >();
        yield* Deferred.fail(
          failing,
          new ManagedRelay.ManagedRelayRequestFailedError({
            action: "get relay environment status",
            cause: new Error("Relay request failed."),
          }),
        );
        yield* Ref.set(harness.statusRequests, new Map([[host.environmentId, failing]]));
        yield* discovery.refresh;

        const row = (yield* SubscriptionRef.get(discovery.state)).environments.get(
          host.environmentId,
        )!;
        expect(row.availability).toBe("error");
        const descriptor = Option.getOrThrow(row.status).descriptor!;
        expect(orchestrationProtocolCompatibilityError(descriptor)?.reason).toBe("unsupported");
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );
  it.effect("a list answer that lands after going offline updates the rows but stays stale", () =>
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

        const gate = yield* makeGate;
        yield* Ref.set(harness.listGate, gate);
        yield* Ref.set(harness.listedEnvironments, [environments[1]!]);
        const late = yield* Effect.forkChild(discovery.refresh, { startImmediately: true });
        yield* Deferred.await(gate.entered);
        yield* SubscriptionRef.set(harness.networkStatus, "offline");
        yield* SubscriptionRef.changes(discovery.state).pipe(
          Stream.filter((state) => state.offline),
          Stream.runHead,
        );
        yield* Deferred.succeed(gate.release, undefined);
        yield* Fiber.join(late);

        const offline = yield* SubscriptionRef.get(discovery.state);
        expect([...offline.environments.keys()]).toEqual([environments[1]!.environmentId]);
        expect(offline.offline).toBe(true);
        expect(Option.getOrThrow(offline.membership).fresh).toBe(false);
        expect(
          RelayEnvironmentDiscovery.relayEnvironmentRegistration(
            offline,
            environments[0]!.environmentId,
          ),
        ).toBe("unknown");

        yield* SubscriptionRef.set(harness.networkStatus, "online");
        const back = yield* SubscriptionRef.changes(discovery.state).pipe(
          Stream.filter(
            (state) => Option.getOrUndefined(state.membership)?.fresh === true && !state.offline,
          ),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(Option.getOrThrow(back.membership).listing).toBe(3);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );
  it.effect("a token the signed-in account cannot get keeps its rows, as a failed refresh", () =>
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
        const listed = yield* SubscriptionRef.get(discovery.state);

        yield* Ref.set(harness.tokenBlocked, true);
        // A background check stays quiet; an explicit refresh shows the failure.
        yield* harness.wake("application-active");
        const quiet = yield* SubscriptionRef.changes(discovery.state).pipe(
          Stream.filter((state) => Option.getOrUndefined(state.membership)?.fresh === false),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(quiet.environments).toEqual(listed.environments);
        expect(Option.isNone(quiet.error)).toBe(true);
        yield* discovery.refresh;
        const failed = yield* SubscriptionRef.get(discovery.state);
        expect(failed.environments).toEqual(listed.environments);
        expect(Option.isSome(failed.error)).toBe(true);
        expect(
          RelayEnvironmentDiscovery.relayEnvironmentRegistration(failed, "environment-missing"),
        ).toBe("unknown");

        // Signing out still settles to an empty list.
        yield* Ref.set(harness.clerkToken, null);
        yield* discovery.refresh;
        const signedOut = yield* SubscriptionRef.get(discovery.state);
        expect(signedOut.environments.size).toBe(0);
        expect(Option.isNone(signedOut.membership)).toBe(true);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("connectivity is applied while a refresh runs", () =>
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
        const settled = (
          check: (state: RelayEnvironmentDiscovery.RelayEnvironmentDiscoveryState) => boolean,
        ) =>
          SubscriptionRef.changes(discovery.state).pipe(
            Stream.filter(check),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          );

        // Offline, then online again while a listing reads its token: back online clears
        // `offline` at once, and that listing is fresh.
        const tokenGate = yield* makeGate;
        yield* Ref.set(harness.tokenGate, tokenGate);
        const listing = yield* Effect.forkChild(discovery.refresh, { startImmediately: true });
        yield* Deferred.await(tokenGate.entered);
        yield* SubscriptionRef.set(harness.networkStatus, "offline");
        yield* settled((state) => state.offline);
        yield* SubscriptionRef.set(harness.networkStatus, "online");
        yield* settled((state) => !state.offline);
        yield* Deferred.succeed(tokenGate.release, undefined);
        yield* Fiber.join(listing);
        const online = yield* settled(
          (state) => !state.refreshing && Option.getOrUndefined(state.membership)?.fresh === true,
        );
        expect(online.offline).toBe(false);

        // Offline while the reconnect refresh's list request is out: applied at once, so the
        // answer that lands next stays stale.
        yield* SubscriptionRef.set(harness.networkStatus, "offline");
        yield* settled((state) => state.offline);
        const listGate = yield* makeGate;
        yield* Ref.set(harness.listGate, listGate);
        yield* SubscriptionRef.set(harness.networkStatus, "online");
        yield* Deferred.await(listGate.entered);
        yield* SubscriptionRef.set(harness.networkStatus, "offline");
        yield* settled((state) => state.offline);
        const listedBefore = yield* Ref.get(harness.listCalls);
        yield* Deferred.succeed(listGate.release, undefined);
        const answered = yield* settled(
          (state) =>
            Option.getOrUndefined(state.membership)?.listing === listedBefore && !state.refreshing,
        );
        expect(answered.offline).toBe(true);
        expect(Option.getOrThrow(answered.membership).fresh).toBe(false);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("a failed check is no answer, though the row keeps its last one on show", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const host = environments[0]!;
      yield* Ref.set(harness.listedEnvironments, [host]);
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        const requests = yield* Ref.get(harness.statusRequests);
        yield* Deferred.succeed(requests.get(host.environmentId)!, status(host, "online"));
        yield* Effect.yieldNow;
        yield* discovery.refresh;
        const answered = (yield* SubscriptionRef.get(discovery.state)).environments.get(
          host.environmentId,
        )!;
        expect(answered.answeredListing).toBe(1);

        const failing = yield* Deferred.make<
          RelayEnvironmentStatusResponse,
          ManagedRelay.ManagedRelayClientError
        >();
        yield* Deferred.fail(
          failing,
          new ManagedRelay.ManagedRelayRequestFailedError({
            action: "get relay environment status",
            cause: new Error("Relay request failed."),
          }),
        );
        yield* Ref.set(harness.statusRequests, new Map([[host.environmentId, failing]]));
        yield* discovery.refresh;
        const row = (yield* SubscriptionRef.get(discovery.state)).environments.get(
          host.environmentId,
        )!;
        expect(row).toMatchObject({ availability: "error", status: answered.status });
        expect(row.answeredListing).toBeUndefined();
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );
  it.effect.each([
    { name: "while its first token is exchanged", holdExchange: 1, rejectFirstStatus: false },
    { name: "while a rejected token is exchanged again", holdExchange: 2, rejectFirstStatus: true },
  ])("a host switched off $name sends no further status request", (scenario) => {
    const host = environments[0]!;
    const relay = scriptedRelay(host);
    relay.script.holdExchange = scenario.holdExchange;
    relay.script.rejectFirstStatus = scenario.rejectFirstStatus;
    const sentBeforeOff = scenario.rejectFirstStatus ? 1 : 0;
    return Effect.gen(function* () {
      const real = yield* ManagedRelay.ManagedRelayClient;
      const harness = yield* makeHarness({ getEnvironmentStatus: real.getEnvironmentStatus });
      yield* Ref.set(harness.listedEnvironments, [host]);
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        const row = SubscriptionRef.get(discovery.state).pipe(
          Effect.map((state) => state.environments.get(host.environmentId)),
        );
        yield* Effect.yieldNow;
        const listing = yield* Effect.forkChild(discovery.refresh, { startImmediately: true });
        yield* Effect.promise(() => relay.script.held.promise);
        yield* discovery.setSwitchedOff(new Set([host.environmentId]));
        relay.script.release.resolve();
        yield* Fiber.join(listing);
        expect(relay.script.statusRequests).toBe(sentBeforeOff);
        expect((yield* row)?.availability).toBe("unchecked");

        // Switched back on, it is checked once.
        yield* discovery.setSwitchedOff(new Set());
        yield* SubscriptionRef.changes(discovery.state).pipe(
          Stream.filter(
            (state) => state.environments.get(host.environmentId)?.availability === "online",
          ),
          Stream.runHead,
        );
        expect(relay.script.statusRequests).toBe(sentBeforeOff + 1);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }).pipe(
      Effect.ensuring(Effect.sync(() => relay.script.release.resolve())),
      Effect.provide(layerRealRelay(relay.fetchFn)),
    );
  });
  it.effect.each([
    { name: "back online before its answer lands", onlineBeforeAnswer: true },
    { name: "its answer landing while offline", onlineBeforeAnswer: false },
  ])("a list request out during an offline notice is never fresh ($name)", (scenario) =>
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
        const reached = (
          check: (state: RelayEnvironmentDiscovery.RelayEnvironmentDiscoveryState) => boolean,
        ) =>
          SubscriptionRef.changes(discovery.state).pipe(
            Stream.filter(check),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          );
        const answered = (listing: number) =>
          reached((state) => Option.getOrUndefined(state.membership)?.listing === listing);

        const gate = yield* makeGate;
        yield* Ref.set(harness.listGate, gate);
        const straddling = yield* Effect.forkChild(discovery.refresh, { startImmediately: true });
        yield* Deferred.await(gate.entered);
        yield* SubscriptionRef.set(harness.networkStatus, "offline");
        yield* reached((state) => state.offline);
        if (scenario.onlineBeforeAnswer) {
          yield* SubscriptionRef.set(harness.networkStatus, "online");
          yield* reached((state) => !state.offline);
        }
        const answer = yield* answered(2).pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.succeed(gate.release, undefined);
        yield* Fiber.join(straddling);
        expect(Option.getOrThrow((yield* Fiber.join(answer)).membership).fresh).toBe(false);

        // Connectivity back: a new list request goes out, and only its answer is fresh.
        if (!scenario.onlineBeforeAnswer) {
          yield* SubscriptionRef.set(harness.networkStatus, "online");
        }
        const reconnected = yield* answered(3);
        expect(Option.getOrThrow(reconnected.membership).fresh).toBe(true);
        expect(yield* Ref.get(harness.listCalls)).toBe(3);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );
});
