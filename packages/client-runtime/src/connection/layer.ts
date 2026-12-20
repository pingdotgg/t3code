import type { EnvironmentId } from "@t3tools/contracts";
import type { RelayEnvironmentStatusResponse } from "@t3tools/contracts/relay";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { RelayConnectionRegistration } from "./catalog.ts";
import { orchestrationProtocolCompatibilityError } from "./compatibility.ts";
import { RelayConnectionTarget } from "./model.ts";
import {
  type HostTransportIdentity,
  hostTransportIdentity,
  type LiveSshBridgeHost,
  sameHostTransport,
  SshBridgeHostGateway,
} from "./bridgeHost.ts";

import * as ConnectionResolver from "./resolver.ts";
import * as ConnectionDriver from "./driver.ts";
import * as EnvironmentRegistry from "./registry.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import * as ConnectionOnboarding from "./onboarding.ts";
import { connectionRoutes, hasRelayRoute, isRelayLearnedRoute } from "./routes.ts";
import * as PlatformConnectionSource from "../platform/source.ts";
import * as RelayEnvironmentDiscovery from "../relay/discovery.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as RpcSession from "../rpc/session.ts";

const watchDiscoveredCompatibility = Effect.fn("connection.watchDiscoveredCompatibility")(
  function* () {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
    const seenChecks = new Map<string, RelayEnvironmentStatusResponse>();
    yield* Stream.merge(
      SubscriptionRef.changes(discovery.state),
      SubscriptionRef.changes(registry.entries),
    ).pipe(
      Stream.runForEach(() =>
        Effect.gen(function* () {
          const current = yield* SubscriptionRef.get(discovery.state);
          if (!current.refreshing) {
            for (const environmentId of seenChecks.keys()) {
              if (!current.environments.has(environmentId)) seenChecks.delete(environmentId);
            }
          }
          const registered = yield* SubscriptionRef.get(registry.entries);
          for (const entry of current.environments.values()) {
            const status = Option.getOrNull(entry.status);
            const descriptor = status?.descriptor;
            if (status === null || descriptor === undefined) continue;
            const environmentId = entry.environment.environmentId;
            // A route learned through T3 Connect is another address for the relay host.
            // An independently saved route can reach a different server with the same
            // environment id, such as a preview app that shares the home directory.
            const saved = registered.get(environmentId);
            if (saved === undefined || !hasRelayRoute(saved)) continue;
            const independentRoutes = connectionRoutes(saved).filter(
              (route) => !isRelayLearnedRoute(route),
            );
            if (independentRoutes.length !== 1) continue;
            const previous = seenChecks.get(environmentId);
            const fresh =
              previous?.checkedAt !== status.checkedAt ||
              (previous.descriptor?.orchestrationProtocolVersion ?? 1) !==
                (descriptor.orchestrationProtocolVersion ?? 1) ||
              previous.descriptor?.serverVersion !== descriptor.serverVersion;
            const error = orchestrationProtocolCompatibilityError(descriptor);
            // A replayed health result must not clear a newer socket rejection.
            if (error !== null || fresh) yield* registry.setCompatibility(environmentId, error);
            seenChecks.set(environmentId, status);
          }
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not apply discovered environment compatibility.", { error }),
          ),
        ),
      ),
    );
  },
);

/**
 * Cuts a T3 Connect environment's retry backoff short once a fresh discovery health check
 * confirms the host is online again, such as when the user refocuses the app.
 */
const wakeBackedOffDiscoveredEnvironments = Effect.fn(
  "connection.wakeBackedOffDiscoveredEnvironments",
)(function* () {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
  const seenOnlineChecks = new Map<string, string>();
  yield* SubscriptionRef.changes(discovery.state).pipe(
    Stream.runForEach((current) =>
      Effect.gen(function* () {
        if (!current.refreshing) {
          for (const environmentId of seenOnlineChecks.keys()) {
            if (!current.environments.has(environmentId)) seenOnlineChecks.delete(environmentId);
          }
        }
        const registered = yield* SubscriptionRef.get(registry.entries);
        for (const entry of current.environments.values()) {
          const environmentId = entry.environment.environmentId;
          const status = Option.getOrNull(entry.status);
          if (entry.availability !== "online" || status === null) continue;
          if (seenOnlineChecks.get(environmentId) === status.checkedAt) continue;
          seenOnlineChecks.set(environmentId, status.checkedAt);
          const saved = registered.get(environmentId);
          if (saved === undefined || !saved.enabled || !hasRelayRoute(saved)) continue;
          if (
            status.descriptor !== undefined &&
            orchestrationProtocolCompatibilityError(status.descriptor) !== null
          ) {
            continue;
          }
          const connectionState = yield* registry.state(environmentId).pipe(
            Effect.catchTags({
              EnvironmentNotRegisteredError: () => Effect.undefined,
            }),
          );
          if (connectionState?.phase === "backoff") {
            yield* registry.retryNow(environmentId);
          }
        }
      }),
    ),
  );
});

/**
 * Saves every compatible environment the T3 Connect account lists, so a signed-in client
 * connects to all of them. A listing saves only in the relay generation it started in, so a
 * listing still in memory does not undo the sign-out cleanup.
 */
const adoptDiscoveredEnvironments = Effect.fn("connection.adoptDiscoveredEnvironments")(
  function* () {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
    // Unset until a listing starts here: what discovery already holds may predate a sign-out.
    let listingGeneration: number | undefined;
    let asked = false;
    const scope = yield* Effect.scope;
    const catalogLoadedRef = registry.persistedCatalogLoaded;
    const initiallyLoaded =
      catalogLoadedRef === undefined || (yield* SubscriptionRef.get(catalogLoadedRef));
    const discoveryUpdates = SubscriptionRef.changes(discovery.state).pipe(
      // Stamped ahead of the buffer, so a listing that waits behind a slow save keeps the
      // generation it started in and a sign-out cleanup in between still rejects it.
      Stream.mapEffect(
        Effect.fnUntraced(function* (current) {
          if (!asked) {
            // The first state replays what discovery holds. Discovery lists only on request, and
            // nothing else asks before a settings page opens, so ask once this subscription is live.
            asked = true;
            yield* discovery.refresh.pipe(Effect.forkIn(scope));
          } else if (!current.listed && current.refreshing) {
            // Only a refresh that starts. A reset or an offline update is not a new listing.
            listingGeneration = yield* registry.relayGeneration;
          }
          return { current, generation: listingGeneration };
        }),
      ),
      Stream.buffer({ capacity: "unbounded" }),
    );
    const updates =
      initiallyLoaded || catalogLoadedRef === undefined
        ? discoveryUpdates
        : Stream.merge(
            discoveryUpdates,
            SubscriptionRef.changes(catalogLoadedRef).pipe(
              Stream.filter((loaded) => loaded),
              Stream.take(1),
              Stream.mapEffect(() =>
                SubscriptionRef.get(discovery.state).pipe(
                  Effect.map((current) => ({ current, generation: listingGeneration })),
                ),
              ),
            ),
          );
    yield* updates.pipe(
      Stream.runForEach(
        Effect.fnUntraced(function* ({ current, generation }) {
          if (!current.listed || generation === undefined) return;
          if (catalogLoadedRef !== undefined && !(yield* SubscriptionRef.get(catalogLoadedRef))) {
            return;
          }
          const saved = yield* SubscriptionRef.get(registry.entries);
          for (const { environment, availability, status } of current.environments.values()) {
            const environmentId = environment.environmentId;
            // A machine saved over another route gets no T3 Connect route. An incompatible host
            // is saved when a later health check accepts it.
            const descriptor = Option.getOrUndefined(status)?.descriptor;
            if (
              saved.has(environmentId) ||
              availability === "checking" ||
              (descriptor !== undefined &&
                orchestrationProtocolCompatibilityError(descriptor) !== null)
            ) {
              continue;
            }
            yield* registry
              .register(
                new RelayConnectionRegistration({
                  target: new RelayConnectionTarget({ environmentId, label: environment.label }),
                }),
                { adopt: generation },
              )
              .pipe(
                Effect.catch((error) =>
                  Effect.logWarning("Could not save a discovered T3 Connect environment.", {
                    environmentId,
                    error,
                  }),
                ),
              );
          }
        }),
      ),
    );
  },
);

/**
 * Watches relay hosts referenced by saved `BridgedConnectionProfile` routes so bridged
 * environments connect as soon as their host A connects and automatically re-prepare if A
 * switches routes (e.g. T3 Connect <-> Tailscale/LAN) or disconnects.
 */
const watchBridgedHosts = Effect.fn("connection.watchBridgedHosts")(function* () {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const scope = yield* Effect.scope;
  const watchers = new Map<EnvironmentId, Fiber.Fiber<void, never>>();

  const notifyDependents = Effect.fn("connection.watchBridgedHosts.notify")(function* (
    viaEnvironmentId: EnvironmentId,
    hostConnected: boolean,
    replaceActiveLeases: boolean,
  ) {
    const entries = yield* SubscriptionRef.get(registry.entries);
    for (const [environmentId, entry] of entries) {
      if (!entry.enabled) continue;
      const dependsOnHost = connectionRoutes(entry).some(
        (route) =>
          Option.isSome(route.profile) &&
          route.profile.value._tag === "BridgedConnectionProfile" &&
          route.profile.value.viaEnvironmentId === viaEnvironmentId,
      );
      if (!dependsOnHost) continue;
      const status = yield* registry
        .run(
          environmentId,
          Effect.gen(function* () {
            const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
            const [state, prepared] = yield* Effect.all([
              SubscriptionRef.get(supervisor.state),
              SubscriptionRef.get(supervisor.prepared),
            ]);
            return { state, prepared };
          }),
        )
        .pipe(Effect.catchTags({ EnvironmentNotRegisteredError: () => Effect.undefined }));
      if (status === undefined) continue;
      const usingThisBridge =
        Option.isSome(status.prepared) &&
        status.prepared.value.bridgeAuth?.viaEnvironmentId === viaEnvironmentId;
      // When host A switches transport/origin or drops while B is live over it, replace B's lease
      // rather than probing with retryNow (which keeps an already-connected socket on the old host
      // session). For initial sync or backed-off environments, wake them without tearing down live leases.
      if (replaceActiveLeases && usingThisBridge) {
        yield* registry
          .run(
            environmentId,
            Effect.flatMap(EnvironmentSupervisor.EnvironmentSupervisor, (supervisor) =>
              supervisor.disconnect.pipe(Effect.andThen(supervisor.connect)),
            ),
          )
          .pipe(Effect.catchTags({ EnvironmentNotRegisteredError: () => Effect.void }));
      } else if (hostConnected && status.state.phase === "backoff") {
        yield* registry.retryNow(environmentId);
      }
    }
  });

  const syncWatchers = Effect.fn("connection.watchBridgedHosts.sync")(function* (
    entries: ReadonlyMap<EnvironmentId, import("./catalog.ts").ConnectionCatalogEntry>,
  ) {
    const neededHosts = new Set<EnvironmentId>();
    for (const entry of entries.values()) {
      for (const route of connectionRoutes(entry)) {
        if (
          Option.isSome(route.profile) &&
          route.profile.value._tag === "BridgedConnectionProfile"
        ) {
          neededHosts.add(route.profile.value.viaEnvironmentId);
        }
      }
    }
    for (const [hostId, fiber] of watchers) {
      if (!neededHosts.has(hostId)) {
        watchers.delete(hostId);
        yield* Fiber.interrupt(fiber);
      }
    }
    for (const hostId of neededHosts) {
      if (watchers.has(hostId)) continue;
      let previousIdentity: HostTransportIdentity | null | undefined;
      const fiber = yield* registry
        .followStream(
          hostId,
          Stream.unwrap(
            EnvironmentSupervisor.EnvironmentSupervisor.pipe(
              Effect.map((supervisor) =>
                Stream.merge(
                  SubscriptionRef.changes(supervisor.prepared),
                  SubscriptionRef.changes(supervisor.session),
                ).pipe(
                  Stream.mapEffect(() =>
                    Effect.all([
                      SubscriptionRef.get(supervisor.prepared),
                      SubscriptionRef.get(supervisor.session),
                    ]).pipe(
                      Effect.map(([prepared, session]) =>
                        hostTransportIdentity(prepared, Option.isSome(session)),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
        )
        .pipe(
          Stream.runForEach((nextIdentity) => {
            if (previousIdentity === undefined) {
              previousIdentity = nextIdentity;
              return nextIdentity !== null ? notifyDependents(hostId, true, false) : Effect.void;
            }
            if (sameHostTransport(nextIdentity, previousIdentity)) return Effect.void;
            previousIdentity = nextIdentity;
            return notifyDependents(hostId, nextIdentity !== null, true);
          }),
          Effect.ignoreCause,
          Effect.forkIn(scope),
        );
      watchers.set(hostId, fiber);
    }
  });

  yield* SubscriptionRef.changes(registry.entries).pipe(Stream.runForEach(syncWatchers));
});

export type ConnectionLayerOptions = RpcSession.RpcSessionOptions &
  RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorizationOptions & {
    readonly routeOrder?: ConnectionDriver.RouteOrder;
  };

export function layerWithOptions(options: ConnectionLayerOptions) {
  let resolveBridgeHost: (
    viaEnvironmentId: EnvironmentId,
  ) => Effect.Effect<LiveSshBridgeHost | null> = () => Effect.succeed(null);
  const layerBridgeHostGateway = Layer.succeed(SshBridgeHostGateway, {
    getHost: Effect.fn("SshBridgeHostGateway.getHost")(function* (viaEnvironmentId) {
      return yield* resolveBridgeHost(viaEnvironmentId);
    }),
  });
  const layerResolver = ConnectionResolver.layer.pipe(Layer.provide(layerBridgeHostGateway));
  const layerDriver = ConnectionDriver.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerResolver,
        RpcSession.layer(options),
        Layer.succeed(ConnectionDriver.ConnectionRouteOrder, options.routeOrder ?? "responsive"),
      ),
    ),
  );
  const layerRegistry = EnvironmentRegistry.layer.pipe(Layer.provide(layerDriver));
  const layerOnboarding = ConnectionOnboarding.layer.pipe(
    Layer.provide(layerRegistry),
    Layer.provide(layerBridgeHostGateway),
  );
  const layerConnectionServices = Layer.mergeAll(
    layerRegistry,
    RelayEnvironmentDiscovery.layer.pipe(Layer.provide(layerRegistry)),
    layerOnboarding,
    layerResolver,
    layerBridgeHostGateway,
  );
  const layerConnectionStartup = Layer.effectDiscard(
    Effect.gen(function* () {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      const platformSource = yield* PlatformConnectionSource.PlatformConnectionSource;
      resolveBridgeHost = (viaEnvironmentId) =>
        registry
          .run(
            viaEnvironmentId,
            Effect.gen(function* () {
              const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
              const [prepared, session] = yield* Effect.all([
                SubscriptionRef.get(supervisor.prepared),
                SubscriptionRef.get(supervisor.session),
              ]);
              if (Option.isNone(prepared) || Option.isNone(session)) return null;
              return { prepared: prepared.value, session: session.value };
            }),
          )
          .pipe(Effect.catchTags({ EnvironmentNotRegisteredError: () => Effect.succeed(null) }));
      yield* watchDiscoveredCompatibility().pipe(Effect.forkScoped);
      yield* watchBridgedHosts().pipe(Effect.forkScoped);
      yield* registry.start;
      yield* wakeBackedOffDiscoveredEnvironments().pipe(Effect.forkScoped);
      // Platform environments are applied first, or this machine's own environment, which the
      // account also lists, would be saved as a T3 Connect one. An empty scan is a local backend
      // that has not answered yet. The wait is bounded so a dead one does not block the rest.
      const platformApplied = yield* Deferred.make<void>();
      const markPlatformApplied = Deferred.succeed(platformApplied, undefined);
      yield* platformSource.registrations.pipe(
        Stream.runForEach((registrations) =>
          registry
            .reconcilePlatform(registrations)
            .pipe(Effect.andThen(registrations.length > 0 ? markPlatformApplied : Effect.void)),
        ),
        Effect.ensuring(markPlatformApplied),
        Effect.forkScoped,
      );
      yield* Deferred.await(platformApplied).pipe(
        Effect.timeoutOption("10 seconds"),
        Effect.andThen(adoptDiscoveredEnvironments()),
        Effect.forkScoped,
      );
    }).pipe(Effect.withSpan("clientRuntime.connection.application.start")),
  );
  return layerConnectionStartup.pipe(
    Layer.provideMerge(layerConnectionServices),
    Layer.provideMerge(
      RemoteEnvironmentAuthorization.layerWithOptions(
        options.directWebSocketHeaders === true ? { directWebSocketHeaders: true } : {},
      ),
    ),
  );
}

export const layer = layerWithOptions({});
