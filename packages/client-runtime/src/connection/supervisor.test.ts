import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import {
  BearerConnectionProfile,
  type ConnectionCatalogEntry,
  type ConnectionRoute,
} from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionDriver from "./driver.ts";
import { BearerConnectionTarget, RelayConnectionTarget, SshConnectionTarget } from "./model.ts";
import { connectionRouteId } from "./routes.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import * as ConnectionWakeups from "./wakeups.ts";

const environmentId = EnvironmentId.make("environment-1");
const RELAY = new RelayConnectionTarget({ environmentId, label: "Host" });
const SSH = new SshConnectionTarget({
  environmentId,
  label: "Host",
  connectionId: "ssh:environment-1",
});
const LEARNED = new BearerConnectionTarget({
  environmentId,
  label: "Host",
  connectionId: "learned:environment-1:https://old.example.test",
});
const READY_DIRECT = new BearerConnectionTarget({
  environmentId,
  label: "Host",
  connectionId: "direct:environment-1:https://ready.example.test",
});
const RELAY_ENTRY: ConnectionCatalogEntry = {
  target: RELAY,
  profile: Option.none(),
  enabled: true,
};
const LEARNED_THEN_RELAY_ENTRY: ConnectionCatalogEntry = {
  target: LEARNED,
  profile: Option.some(
    new BearerConnectionProfile({
      connectionId: LEARNED.connectionId,
      environmentId,
      label: "Host",
      httpBaseUrl: "https://old.example.test/",
      wsBaseUrl: "wss://old.example.test/",
      learned: true,
      authorization: "t3-connect",
    }),
  ),
  alternateRoutes: [{ target: RELAY, profile: Option.none() }],
  enabled: true,
};
const LEARNED_THEN_SSH_ENTRY: ConnectionCatalogEntry = {
  ...LEARNED_THEN_RELAY_ENTRY,
  alternateRoutes: [{ target: SSH, profile: Option.none() }],
};
const LEARNED_THEN_RELAY_THEN_READY_ENTRY: ConnectionCatalogEntry = {
  ...LEARNED_THEN_RELAY_ENTRY,
  alternateRoutes: [
    { target: RELAY, profile: Option.none() },
    {
      target: READY_DIRECT,
      profile: Option.some(
        new BearerConnectionProfile({
          connectionId: READY_DIRECT.connectionId,
          environmentId,
          label: "Host",
          httpBaseUrl: "https://ready.example.test/",
          wsBaseUrl: "wss://ready.example.test/",
          authorization: "t3-connect",
        }),
      ),
    },
  ],
};

it.effect("a resume does not adopt a route withdrawn while its replacement connected", () =>
  Effect.gen(function* () {
    const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
    const probed = yield* Deferred.make<void>();
    const replacementDialing = yield* Deferred.make<void>();
    const finishReplacement = yield* Deferred.make<void>();
    let dials = 0;

    const dependencies = Layer.mergeAll(
      Layer.succeed(
        Connectivity.Connectivity,
        Connectivity.Connectivity.of({ status: Effect.succeed("online"), changes: Stream.never }),
      ),
      Layer.succeed(
        ConnectionWakeups.ConnectionWakeups,
        ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.fromQueue(wakeups) }),
      ),
      Layer.succeed(
        ConnectionDriver.ConnectionDriver,
        ConnectionDriver.ConnectionDriver.of({
          connect: () =>
            Effect.gen(function* () {
              dials += 1;
              const dial = dials;
              // The relay stops answering, so the resume's replacement falls back to the other route.
              const target = dial === 2 ? LEARNED : RELAY;
              if (dial === 2) {
                yield* Deferred.succeed(replacementDialing, undefined);
                yield* Deferred.await(finishReplacement);
              }
              return {
                prepared: {
                  environmentId,
                  label: "Host",
                  httpBaseUrl: "https://host.example.test",
                  socketUrl: "wss://host.example.test/ws",
                  httpAuthorization: null,
                  target,
                },
                session: {
                  client: {} as WsRpcProtocolClient,
                  initialConfig: Effect.never,
                  subscribeServerConfig: () => Stream.never,
                  ready: Effect.void,
                  probe: Deferred.succeed(probed, undefined).pipe(Effect.andThen(Effect.never)),
                  socketOpened: Effect.void,
                  inboundFrames: Effect.succeed(0),
                  awaitingReply: Effect.succeed(false),
                  closed: Effect.never,
                },
                refusedRouteIds: [],
              };
            }),
          preflight: () => Effect.succeed("silent"),
          checkHost: () => Effect.succeed("unchecked"),
        }),
      ),
    );

    const supervisor = yield* EnvironmentSupervisor.make(LEARNED_THEN_RELAY_ENTRY, {
      initiallyDesired: true,
      initialPreferredRouteId: Option.some(connectionRouteId(RELAY)),
    }).pipe(Effect.provide(dependencies));
    const connected = (generation: number) =>
      SubscriptionRef.changes(supervisor.state).pipe(
        Stream.filter((state) => state.phase === "connected" && state.generation === generation),
        Stream.runHead,
      );

    yield* connected(1);
    yield* Queue.offer(wakeups, "application-active-probe");
    yield* Deferred.await(probed);
    yield* TestClock.adjust("150 millis");
    yield* Deferred.await(replacementDialing);

    yield* supervisor.updateEntry!(RELAY_ENTRY);
    yield* Deferred.succeed(finishReplacement, undefined);
    yield* connected(2);

    const active = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared));
    expect(connectionRouteId(active.target)).toBe(connectionRouteId(RELAY));
  }),
);

it.effect("a direct route that stalls during setup is not blamed on T3 Connect", () =>
  Effect.gen(function* () {
    const synchronizing = yield* Deferred.make<void>();
    const dependencies = Layer.mergeAll(
      Layer.succeed(
        Connectivity.Connectivity,
        Connectivity.Connectivity.of({ status: Effect.succeed("online"), changes: Stream.never }),
      ),
      Layer.succeed(
        ConnectionWakeups.ConnectionWakeups,
        ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.never }),
      ),
      Layer.succeed(
        ConnectionDriver.ConnectionDriver,
        ConnectionDriver.ConnectionDriver.of({
          connect: (_entry, reportProgress) =>
            Effect.gen(function* () {
              const prepared = {
                environmentId,
                label: "Host",
                httpBaseUrl: "https://old.example.test",
                socketUrl: "wss://old.example.test/ws",
                httpAuthorization: null,
                target: LEARNED,
              };
              yield* reportProgress({ stage: "preparing", target: LEARNED });
              yield* reportProgress({ stage: "opening", prepared });
              yield* reportProgress({
                stage: "synchronizing",
                prepared,
                session: {
                  client: {} as WsRpcProtocolClient,
                  initialConfig: Effect.never,
                  subscribeServerConfig: () => Stream.never,
                  ready: Effect.never,
                  probe: Effect.never,
                  socketOpened: Effect.void,
                  inboundFrames: Effect.succeed(0),
                  awaitingReply: Effect.succeed(false),
                  closed: Effect.never,
                },
              });
              yield* Deferred.succeed(synchronizing, undefined);
              return yield* Effect.never;
            }),
          preflight: () => Effect.succeed("silent"),
          checkHost: () => Effect.succeed("unchecked"),
        }),
      ),
    );

    const supervisor = yield* EnvironmentSupervisor.make(LEARNED_THEN_RELAY_ENTRY, {
      initiallyDesired: true,
    }).pipe(Effect.provide(dependencies));

    yield* Deferred.await(synchronizing);
    yield* TestClock.adjust("3 minutes");
    const failed = yield* SubscriptionRef.changes(supervisor.state).pipe(
      Stream.filter((state) => state.lastFailure !== null),
      Stream.runHead,
    );

    expect(Option.getOrThrow(failed).lastFailure?.message).toBe(
      "Host did not respond during connection setup.",
    );
  }),
);

const httpOriginUpgrade = (
  entry: ConnectionCatalogEntry,
  fallback: RelayConnectionTarget | SshConnectionTarget | BearerConnectionTarget,
  preflight: (
    _entry: ConnectionCatalogEntry,
    route: ConnectionRoute,
  ) => Effect.Effect<ConnectionDriver.RoutePreflight> = () => Effect.succeed("unchecked"),
) =>
  Effect.gen(function* () {
    let dials = 0;
    const onlyRouteIds: Array<string | undefined> = [];
    const dependencies = Layer.mergeAll(
      Layer.succeed(
        Connectivity.Connectivity,
        Connectivity.Connectivity.of({ status: Effect.succeed("online"), changes: Stream.never }),
      ),
      Layer.succeed(
        ConnectionWakeups.ConnectionWakeups,
        ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.never }),
      ),
      Layer.succeed(
        ConnectionDriver.ConnectionDriver,
        ConnectionDriver.ConnectionDriver.of({
          connect: (_entry, _reportProgress, options) =>
            Effect.sync(() => {
              dials += 1;
              onlyRouteIds.push(options?.onlyRouteId);
              const target = dials === 1 ? LEARNED : fallback;
              const session = {
                client: {} as WsRpcProtocolClient,
                initialConfig: Effect.never,
                subscribeServerConfig: () => Stream.never,
                ready: Effect.void,
                probe: Effect.never,
                socketOpened: Effect.void,
                inboundFrames: Effect.succeed(0),
                awaitingReply: Effect.succeed(false),
                closed: Effect.never,
              };
              return {
                prepared: {
                  environmentId,
                  label: "Host",
                  httpBaseUrl:
                    target === LEARNED
                      ? "https://old.example.test"
                      : target === READY_DIRECT
                        ? "https://ready.example.test"
                        : "https://fallback.example.test",
                  socketUrl: "wss://host.example.test/ws",
                  httpAuthorization: null,
                  target,
                },
                session,
                refusedRouteIds: [],
              };
            }),
          preflight,
          checkHost: () => Effect.succeed("silent"),
        }),
      ),
    );

    const supervisor = yield* EnvironmentSupervisor.make(entry, {
      initiallyDesired: true,
    }).pipe(Effect.provide(dependencies));
    yield* Effect.yieldNow;
    expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("connected");

    const connectedGeneration2 = yield* SubscriptionRef.changes(supervisor.state).pipe(
      Stream.filter((state) => state.phase === "connected" && state.generation === 2),
      Stream.runHead,
      Effect.forkScoped,
    );
    yield* supervisor.checkHttpOrigin!;
    yield* Fiber.join(connectedGeneration2);
    expect(dials).toBe(2);
    expect(onlyRouteIds[1]).toBe(connectionRouteId(fallback));
    const active = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared));
    expect(connectionRouteId(active.target)).toBe(connectionRouteId(fallback));
  });

it.effect("an HTTP origin check upgrades to an unchecked relay route", () =>
  httpOriginUpgrade(LEARNED_THEN_RELAY_ENTRY, RELAY),
);

it.effect("an HTTP origin check upgrades to an unchecked SSH route", () =>
  httpOriginUpgrade(LEARNED_THEN_SSH_ENTRY, SSH),
);

it.effect("an HTTP origin check prefers a ready direct route over an unchecked relay", () =>
  httpOriginUpgrade(LEARNED_THEN_RELAY_THEN_READY_ENTRY, READY_DIRECT, (_entry, route) =>
    Effect.succeed(route.target._tag === "RelayConnectionTarget" ? "unchecked" : "ready"),
  ),
);
