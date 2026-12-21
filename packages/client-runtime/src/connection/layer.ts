import type { RelayEnvironmentStatusResponse } from "@t3tools/contracts/relay";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { RelayConnectionRegistration } from "./catalog.ts";
import { orchestrationProtocolCompatibilityError } from "./compatibility.ts";
import { RelayConnectionTarget } from "./model.ts";

import * as ConnectionResolver from "./resolver.ts";
import * as ConnectionDriver from "./driver.ts";
import * as EnvironmentRegistry from "./registry.ts";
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
 * connects to all of them. Each state carries the relay generation captured when its refresh
 * started, so a listing queued across sign-out cannot re-adopt old environments.
 */
export type CloudAdoptionStatus = "pending" | "unauthenticated" | "settled" | "unavailable";

export interface CloudAdoptionState {
  readonly status: CloudAdoptionStatus;
  readonly accountId: string | null;
  readonly sessionId?: number | null;
}

export const INITIAL_CLOUD_ADOPTION_STATE: CloudAdoptionState = {
  status: "pending",
  accountId: null,
  sessionId: null,
};

export class CloudEnvironmentAdoption extends Context.Service<
  CloudEnvironmentAdoption,
  {
    readonly state: SubscriptionRef.SubscriptionRef<CloudAdoptionState>;
  }
>()("@t3tools/client-runtime/connection/layer/CloudEnvironmentAdoption") {}

const adoptDiscoveredEnvironments = Effect.fn("connection.adoptDiscoveredEnvironments")(function* (
  adoptionState?: SubscriptionRef.SubscriptionRef<CloudAdoptionState>,
) {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
  let asked = false;
  const scope = yield* Effect.scope;
  const setAdoption = (next: CloudAdoptionState) =>
    adoptionState === undefined ? Effect.void : SubscriptionRef.set(adoptionState, next);
  yield* SubscriptionRef.changes(discovery.state).pipe(
    Stream.runForEach(
      Effect.fnUntraced(function* (current) {
        if (!asked) {
          // The first state replays what discovery holds. Discovery lists only on request, and
          // nothing else asks before a settings page opens, so ask once this subscription is live.
          asked = true;
          yield* discovery.refresh.pipe(Effect.forkIn(scope));
          return;
        }
        const accountId = current.accountId ?? null;
        const sessionId = current.sessionId ?? null;
        const generation = current.relayGeneration;
        if (current.refreshing && !current.listed) {
          yield* setAdoption({ status: "pending", accountId, sessionId });
          return;
        }
        if (current.unauthenticated) {
          yield* setAdoption({ status: "unauthenticated", accountId, sessionId });
          return;
        }
        if (current.offline || Option.isSome(current.error)) {
          if (
            !current.listed ||
            generation === undefined ||
            (yield* registry.relayGeneration) === generation
          ) {
            yield* setAdoption({ status: "unavailable", accountId, sessionId });
          }
          return;
        }
        if (!current.listed || generation === undefined) {
          yield* setAdoption({ status: "pending", accountId, sessionId });
          return;
        }
        if ((yield* registry.relayGeneration) !== generation) {
          return;
        }
        const saved = yield* SubscriptionRef.get(registry.entries);
        let registrationFailed = false;
        let hasChecking = false;
        for (const { environment, availability, status } of current.environments.values()) {
          const environmentId = environment.environmentId;
          // A machine saved over another route gets no T3 Connect route. An incompatible host
          // is saved when a later health check accepts it.
          const descriptor = Option.getOrUndefined(status)?.descriptor;
          if (availability === "checking") {
            hasChecking = true;
            continue;
          }
          if (
            saved.has(environmentId) ||
            (descriptor !== undefined &&
              orchestrationProtocolCompatibilityError(descriptor) !== null)
          ) {
            continue;
          }
          const save = registry.register(
            new RelayConnectionRegistration({
              target: new RelayConnectionTarget({ environmentId, label: environment.label }),
            }),
            { adopt: generation },
          );
          const failed = yield* (
            current.refreshing ? save : save.pipe(Effect.retry({ times: 1 }))
          ).pipe(
            Effect.as(false),
            Effect.catch((error) =>
              Effect.logWarning("Could not save a discovered T3 Connect environment.", {
                environmentId,
                error,
              }).pipe(Effect.as(true)),
            ),
          );
          if (failed) registrationFailed = true;
        }
        if ((yield* registry.relayGeneration) !== generation) {
          return;
        }
        yield* setAdoption({
          status:
            current.refreshing || hasChecking
              ? "pending"
              : registrationFailed
                ? "unavailable"
                : "settled",
          accountId,
          sessionId,
        });
      }),
    ),
  );
});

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
  const layerDiscovery = Layer.effect(
    RelayEnvironmentDiscovery.RelayEnvironmentDiscovery,
    Effect.gen(function* () {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      return yield* RelayEnvironmentDiscovery.make({
        readRelayGeneration: registry.relayGeneration,
      });
    }),
  ).pipe(Layer.provide(layerRegistry));
  const layerCloudAdoption = Layer.effect(
    CloudEnvironmentAdoption,
    SubscriptionRef.make<CloudAdoptionState>(INITIAL_CLOUD_ADOPTION_STATE).pipe(
      Effect.map((state) => CloudEnvironmentAdoption.of({ state })),
    ),
  );
  const layerConnectionServices = Layer.mergeAll(
    layerRegistry,
    layerDiscovery,
    layerCloudAdoption,
    layerOnboarding,
    ConnectionResolver.layer,
  );
  const layerConnectionStartup = Layer.effectDiscard(
    Effect.gen(function* () {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      const platformSource = yield* PlatformConnectionSource.PlatformConnectionSource;
      const cloudAdoption = yield* CloudEnvironmentAdoption;
      yield* watchDiscoveredCompatibility().pipe(Effect.forkScoped);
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
        Effect.andThen(adoptDiscoveredEnvironments(cloudAdoption.state)),
        Effect.forkScoped,
      );
    }).pipe(Effect.withSpan("clientRuntime.connection.application.start")),
  );
  const layerServerConfigSubscription = Layer.succeed(RpcSession.ServerConfigSubscription, options);
  return layerConnectionStartup.pipe(
    Layer.provideMerge(layerConnectionServices),
    Layer.provideMerge(layerServerConfigSubscription),
    Layer.provideMerge(
      RemoteEnvironmentAuthorization.layerWithOptions(
        options.directWebSocketHeaders === true ? { directWebSocketHeaders: true } : {},
      ),
    ),
  );
}

export const layer = layerWithOptions({});
