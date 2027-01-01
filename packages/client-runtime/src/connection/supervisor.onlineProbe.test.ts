import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { ConnectionCatalogEntry } from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionDriver from "./driver.ts";
import { PrimaryConnectionTarget, type NetworkStatus } from "./model.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import * as ConnectionWakeups from "./wakeups.ts";

const environmentId = EnvironmentId.make("env-online-probe");
const PRIMARY = new PrimaryConnectionTarget({
  environmentId,
  label: "Local",
  httpBaseUrl: "http://127.0.0.1:3773",
  wsBaseUrl: "ws://127.0.0.1:3773/ws",
});
const ENTRY: ConnectionCatalogEntry = {
  target: PRIMARY,
  profile: Option.none(),
  enabled: true,
};

it.effect(
  "probes and replaces a silent dead socket immediately when connectivity transitions to online",
  () =>
    Effect.gen(function* () {
      const networkChanges = yield* Queue.unbounded<NetworkStatus>();
      const probed = yield* Deferred.make<void>();
      const frameArrived = yield* Deferred.make<void>();
      let connectCount = 0;

      const dependencies = Layer.mergeAll(
        Layer.succeed(
          Connectivity.Connectivity,
          Connectivity.Connectivity.of({
            status: Effect.succeed("unknown" as const),
            changes: Stream.fromQueue(networkChanges),
          }),
        ),
        Layer.succeed(
          ConnectionWakeups.ConnectionWakeups,
          ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.never }),
        ),
        Layer.succeed(
          ConnectionDriver.ConnectionDriver,
          ConnectionDriver.ConnectionDriver.of({
            connect: (entry) =>
              Effect.sync(() => {
                connectCount += 1;
                const generation = connectCount;
                return {
                  prepared: {
                    environmentId,
                    label: entry.target.label,
                    target: entry.target,
                    httpBaseUrl: "http://127.0.0.1:3773",
                    socketUrl: "ws://127.0.0.1:3773/ws",
                    httpAuthorization: null,
                  },
                  session: {
                    client: {} as WsRpcProtocolClient,
                    initialConfig: Effect.succeed({} as never),
                    subscribeServerConfig: () => Stream.never,
                    ready: Effect.void,
                    socketOpened: Effect.void,
                    probe:
                      generation === 1
                        ? Deferred.succeed(probed, undefined).pipe(Effect.andThen(Effect.never))
                        : Effect.void,
                    inboundFrames: Effect.succeed(1),
                    awaitNextFrame: () => Deferred.await(frameArrived),
                    awaitingReply: Effect.succeed(false),
                    closed: Effect.never,
                  },
                  refusedRouteIds: [],
                };
              }),
            preflight: () => Effect.succeed("silent" as const),
            checkHost: () => Effect.succeed("answered" as const),
          }),
        ),
      );

      const supervisor = yield* EnvironmentSupervisor.make(ENTRY, { initiallyDesired: true }).pipe(
        Effect.provide(dependencies),
      );

      yield* SubscriptionRef.changes(supervisor.state).pipe(
        Stream.filter((s) => s.phase === "connected" && s.generation === 1),
        Stream.runHead,
      );

      // Emit browser online event: supervisor must probe and replace the silent dead socket quickly.
      yield* Queue.offer(networkChanges, "online");
      yield* Deferred.await(probed);
      yield* TestClock.adjust("1100 millis");

      yield* SubscriptionRef.changes(supervisor.state).pipe(
        Stream.filter((s) => s.phase === "connected" && s.generation === 2),
        Stream.runHead,
      );
      expect(connectCount).toBe(2);
    }).pipe(Effect.scoped),
);

it.effect(
  "event-driven awaitNextFrame marks a live socket alive without waiting for 100ms polling",
  () =>
    Effect.gen(function* () {
      const networkChanges = yield* Queue.unbounded<NetworkStatus>();
      const probed = yield* Deferred.make<void>();
      const finishProbe = yield* Deferred.make<void>();
      const checkHostStarted = yield* Deferred.make<void>();
      const finishCheckHost = yield* Deferred.make<void>();
      const checkHostInterrupted = yield* Deferred.make<void>();
      const frameArrived = yield* Deferred.make<void>();
      let frames = 1;
      let connectCount = 0;

      const dependencies = Layer.mergeAll(
        Layer.succeed(
          Connectivity.Connectivity,
          Connectivity.Connectivity.of({
            status: Effect.succeed("unknown" as const),
            changes: Stream.fromQueue(networkChanges),
          }),
        ),
        Layer.succeed(
          ConnectionWakeups.ConnectionWakeups,
          ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.never }),
        ),
        Layer.succeed(
          ConnectionDriver.ConnectionDriver,
          ConnectionDriver.ConnectionDriver.of({
            connect: (entry) =>
              Effect.sync(() => {
                connectCount += 1;
                return {
                  prepared: {
                    environmentId,
                    label: entry.target.label,
                    target: entry.target,
                    httpBaseUrl: "http://127.0.0.1:3773",
                    socketUrl: "ws://127.0.0.1:3773/ws",
                    httpAuthorization: null,
                  },
                  session: {
                    client: {} as WsRpcProtocolClient,
                    initialConfig: Effect.succeed({} as never),
                    subscribeServerConfig: () => Stream.never,
                    ready: Effect.void,
                    socketOpened: Effect.void,
                    probe: Deferred.succeed(probed, undefined).pipe(
                      Effect.andThen(Deferred.await(finishProbe)),
                    ),
                    inboundFrames: Effect.sync(() => frames),
                    awaitNextFrame: () => Deferred.await(frameArrived),
                    awaitingReply: Effect.succeed(false),
                    closed: Effect.never,
                  },
                  refusedRouteIds: [],
                };
              }),
            preflight: () => Effect.succeed("silent" as const),
            checkHost: () =>
              Deferred.succeed(checkHostStarted, undefined).pipe(
                Effect.andThen(Deferred.await(finishCheckHost)),
                Effect.onInterrupt(() => Deferred.succeed(checkHostInterrupted, undefined)),
                Effect.as("answered" as const),
              ),
          }),
        ),
      );

      const supervisor = yield* EnvironmentSupervisor.make(ENTRY, { initiallyDesired: true }).pipe(
        Effect.provide(dependencies),
      );

      yield* SubscriptionRef.changes(supervisor.state).pipe(
        Stream.filter((s) => s.phase === "connected" && s.generation === 1),
        Stream.runHead,
      );

      yield* Queue.offer(networkChanges, "online");
      yield* Deferred.await(probed);
      yield* TestClock.adjust("500 millis");
      yield* Deferred.await(checkHostStarted);

      // Keep both finishCheckHost and finishProbe pending: only the event-driven
      // awaitNextFrame notification can interrupt checkHost without advancing TestClock.
      frames = 2;
      yield* Deferred.succeed(frameArrived, undefined);
      yield* Deferred.await(checkHostInterrupted);

      const current = yield* SubscriptionRef.get(supervisor.state);
      expect(current.phase).toBe("connected");
      expect(current.generation).toBe(1);
      expect(connectCount).toBe(1);
    }).pipe(Effect.scoped),
);
