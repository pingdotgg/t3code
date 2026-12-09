import type { RelayEnvironmentStatusResponse } from "@t3tools/contracts/relay";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { EnvironmentId } from "@t3tools/contracts";
import { RelayConnectionRegistration, type ConnectionCatalogEntry } from "./catalog.ts";
import { orchestrationProtocolCompatibilityError } from "./compatibility.ts";
import { RelayConnectionTarget } from "./model.ts";

import * as ConnectionResolver from "./resolver.ts";
import * as ConnectionDriver from "./driver.ts";
import * as EnvironmentRegistry from "./registry.ts";
import * as ConnectionOnboarding from "./onboarding.ts";
import { connectionRoutes, hasRelayRoute, isRelayLearnedRoute } from "./routes.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as PlatformConnectionSource from "../platform/source.ts";
import * as RelayEnvironmentDiscovery from "../relay/discovery.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as RpcSession from "../rpc/session.ts";

// Discovery does not health-check a switched-off environment; switching it on checks it again.
const isSwitchedOff = (entry: ConnectionCatalogEntry) => !entry.enabled;

/** Tells discovery which saved environments are switched off, starting with the saved ones. */
const followSwitchedOffEnvironments = Effect.fn("connection.followSwitchedOffEnvironments")(
  function* () {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
    const apply = (entries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>) =>
      discovery.setSwitchedOff(
        new Set(
          [...entries.values()].filter(isSwitchedOff).map((entry) => entry.target.environmentId),
        ),
      );
    yield* apply(yield* SubscriptionRef.get(registry.entries));
    yield* SubscriptionRef.changes(registry.entries).pipe(
      Stream.runForEach(apply),
      Effect.forkScoped,
    );
  },
);

export const watchDiscoveredCompatibility = Effect.fn("connection.watchDiscoveredCompatibility")(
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
          const listing = Option.getOrUndefined(current.membership)?.listing;
          for (const entry of current.environments.values()) {
            const status = Option.getOrNull(entry.status);
            const descriptor = status?.descriptor;
            // Only the relay's answer in the current listing counts, not one kept on show.
            if (
              status === null ||
              descriptor === undefined ||
              listing === undefined ||
              entry.answeredListing !== listing
            )
              continue;
            const environmentId = entry.environment.environmentId;
            // A route learned through T3 Connect is another address for the relay host.
            // An independently saved route can reach a different server with the same
            // environment id, such as a preview app that shares the home directory.
            const saved = registered.get(environmentId);
            if (saved === undefined || isSwitchedOff(saved) || !hasRelayRoute(saved)) continue;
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
            // Each answer applies once: replayed, it must neither clear a newer socket rejection nor
            // undo a later clear, such as a host update.
            if (fresh) {
              yield* registry.setCompatibility(
                environmentId,
                orchestrationProtocolCompatibilityError(descriptor),
              );
            }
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
 * The listed host that a fresh listing of the signed-in account offers for saving over T3
 * Connect. A host waits for this listing's check: the relay's answer, or a failed check (an error
 * row never outlives its listing), which saves it unless a kept answer says it is incompatible.
 * An incompatible host is saved when a later check accepts it.
 */
function adoptableEnvironment(
  state: RelayEnvironmentDiscovery.RelayEnvironmentDiscoveryState,
  listing: number,
  accountId: string | undefined,
  environmentId: string,
) {
  const membership = Option.getOrUndefined(state.membership);
  const row = state.environments.get(environmentId);
  if (
    !membership?.fresh ||
    membership.listing !== listing ||
    membership.accountId !== accountId ||
    row === undefined ||
    !RelayEnvironmentDiscovery.isRelayConnectable(row.environment) ||
    (row.answeredListing !== listing && Option.isNone(row.error))
  ) {
    return undefined;
  }
  const descriptor = Option.getOrUndefined(row.status)?.descriptor;
  if (descriptor !== undefined && orchestrationProtocolCompatibilityError(descriptor) !== null) {
    return undefined;
  }
  return row.environment;
}

/**
 * Saves every compatible environment the T3 Connect account lists, so a signed-in client
 * connects to all of them. A listing saves only in the relay generation it was stamped with, and
 * only for the account still signed in: clients drop the session before the sign-out cleanup, so a
 * listing stamped after that cleanup is refused too.
 */
export const adoptDiscoveredEnvironments = Effect.fn("connection.adoptDiscoveredEnvironments")(
  function* () {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
    const session = yield* ClientCapabilities.CloudSession;
    // `relayGeneration` stays unset for the listing discovery already holds: it may predate a sign-out.
    let stamp: { readonly listing: number; readonly relayGeneration?: number } | undefined;
    const scope = yield* Effect.scope;
    yield* SubscriptionRef.changes(discovery.state).pipe(
      // Stamped ahead of the buffer, so a listing that waits behind a slow save keeps the
      // generation it started in and a sign-out cleanup in between still rejects it.
      Stream.mapEffect(
        Effect.fnUntraced(function* (current) {
          if (stamp === undefined) {
            // The first state replays what discovery holds. Discovery lists only on request, and
            // nothing else asks before a settings page opens, so ask once this subscription is live.
            stamp = { listing: current.listing };
            yield* discovery.refresh.pipe(Effect.forkIn(scope));
          } else if (stamp.listing !== current.listing) {
            stamp = { listing: current.listing, relayGeneration: yield* registry.relayGeneration };
          }
          return { current, stamp };
        }),
      ),
      Stream.buffer({ capacity: "unbounded" }),
      Stream.runForEach(
        Effect.fnUntraced(function* ({ current, stamp: { listing, relayGeneration: generation } }) {
          if (generation === undefined) return;
          for (const {
            environment: { environmentId },
          } of current.environments.values()) {
            // Checked against the latest state right before each save: a slow save can outlast a
            // newer listing that dropped this host, a sign-out or an account change.
            const latest = yield* SubscriptionRef.get(discovery.state);
            const accountId = Option.getOrUndefined(yield* session.identity)?.accountId;
            const environment = adoptableEnvironment(latest, listing, accountId, environmentId);
            if (
              environment === undefined ||
              (yield* SubscriptionRef.get(registry.entries)).has(environmentId)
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

export type ConnectionLayerOptions = RpcSession.RpcSessionOptions &
  RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorizationOptions & {
    readonly routeOrder?: ConnectionDriver.RouteOrder;
  };

export function layerWithOptions(options: ConnectionLayerOptions) {
  const layerDriver = ConnectionDriver.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ConnectionResolver.layer,
        RpcSession.layer(options),
        Layer.succeed(ConnectionDriver.ConnectionRouteOrder, options.routeOrder ?? "responsive"),
      ),
    ),
  );
  const layerRegistry = EnvironmentRegistry.layer.pipe(Layer.provide(layerDriver));
  const layerOnboarding = ConnectionOnboarding.layer.pipe(Layer.provide(layerRegistry));
  const layerConnectionServices = Layer.mergeAll(
    layerRegistry,
    RelayEnvironmentDiscovery.layer,
    layerOnboarding,
    ConnectionResolver.layer,
  );
  const layerConnectionStartup = Layer.effectDiscard(
    Effect.gen(function* () {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      const platformSource = yield* PlatformConnectionSource.PlatformConnectionSource;
      yield* followSwitchedOffEnvironments();
      yield* watchDiscoveredCompatibility().pipe(Effect.forkScoped);
      yield* registry.start;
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
