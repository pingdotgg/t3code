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
import {
  BearerConnectionProfile,
  SshConnectionProfile,
  type ConnectionCatalogEntry,
} from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionDriver from "./driver.ts";
import { BearerConnectionTarget, RelayConnectionTarget, SshConnectionTarget } from "./model.ts";
import { connectionRouteId } from "./routes.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import * as ConnectionWakeups from "./wakeups.ts";

const environmentId = EnvironmentId.make("environment-1");
const RELAY = new RelayConnectionTarget({ environmentId, label: "Host" });
const LEARNED = new BearerConnectionTarget({
  environmentId,
  label: "Host",
  connectionId: "learned:environment-1:https://old.example.test",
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

it.effect(
  "an adopted SSH replacement stalling in opening times out at 15s and detaches late progress",
  () =>
    Effect.gen(function* () {
      const sshTarget = new SshConnectionTarget({
        environmentId,
        label: "SSH Host",
        connectionId: "ssh:environment-1",
      });
      const sshEntry: ConnectionCatalogEntry = {
        target: sshTarget,
        profile: Option.some(
          new SshConnectionProfile({
            connectionId: sshTarget.connectionId,
            environmentId,
            label: "SSH Host",
            target: {
              alias: "devbox",
              hostname: "devbox.internal",
              username: "julius",
              port: 22,
            },
          }),
        ),
        enabled: true,
      };
      const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
      const probed = yield* Deferred.make<void>();
      const replacementOpening = yield* Deferred.make<void>();
      let lateReportProgress:
        | ((progress: ConnectionDriver.ConnectionDriverProgress) => Effect.Effect<void>)
        | undefined;
      let dials = 0;

      const makeSession = (probe: Effect.Effect<void>) => ({
        client: {} as WsRpcProtocolClient,
        initialConfig: Effect.never,
        subscribeServerConfig: () => Stream.never,
        ready: Effect.void,
        probe,
        socketOpened: Effect.void,
        inboundFrames: Effect.succeed(0),
        awaitingReply: Effect.succeed(false),
        closed: Effect.never,
      });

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
            connect: (_entry, reportProgress) =>
              Effect.gen(function* () {
                dials += 1;
                const dial = dials;
                const prepared = {
                  environmentId,
                  label: "SSH Host",
                  httpBaseUrl: `http://127.0.0.1:${4300 + dial}`,
                  socketUrl: `ws://127.0.0.1:${4300 + dial}/ws`,
                  httpAuthorization: null,
                  target: sshTarget,
                };
                yield* reportProgress({ stage: "preparing", target: sshTarget });
                if (dial === 2) {
                  lateReportProgress = reportProgress;
                  // Enters opening BEFORE 1500ms adoption and stalls before synchronizing.
                  yield* reportProgress({ stage: "opening", prepared });
                  yield* Deferred.succeed(replacementOpening, undefined);
                  return yield* Effect.never;
                }
                const session = makeSession(
                  dial === 1
                    ? Deferred.succeed(probed, undefined).pipe(Effect.andThen(Effect.never))
                    : Effect.void,
                );
                yield* reportProgress({ stage: "opening", prepared });
                yield* reportProgress({ stage: "synchronizing", prepared, session });
                return { prepared, session, refusedRouteIds: [] };
              }),
            preflight: () => Effect.succeed("silent"),
            checkHost: () => Effect.succeed("unchecked"),
          }),
        ),
      );

      const supervisor = yield* EnvironmentSupervisor.make(sshEntry, {
        initiallyDesired: true,
      }).pipe(Effect.provide(dependencies));

      yield* SubscriptionRef.changes(supervisor.state).pipe(
        Stream.filter((s) => s.phase === "connected" && s.generation === 1),
        Stream.runHead,
      );

      yield* Queue.offer(wakeups, "application-active-long");
      yield* Deferred.await(probed);
      yield* TestClock.adjust("150 millis");
      yield* Deferred.await(replacementOpening);
      // Adopt at 1500ms; stage must immediately replay as "opening".
      yield* TestClock.adjust("1400 millis");
      const adoptedState = yield* SubscriptionRef.get(supervisor.state);
      expect(adoptedState.phase).toBe("connecting");
      expect(adoptedState.stage).toBe("opening");
      expect(
        Option.getOrUndefined(yield* SubscriptionRef.get(supervisor.prepared))?.httpBaseUrl,
      ).toBe("http://127.0.0.1:4302");

      // Must time out at 15s (not hang forever and not wait 90s).
      yield* TestClock.adjust("15 seconds");
      const timedOut = yield* SubscriptionRef.get(supervisor.state);
      expect(timedOut.phase).toBe("backoff");
      expect(timedOut.lastFailure?.reason).toBe("timeout");
      expect(Option.isNone(yield* SubscriptionRef.get(supervisor.prepared))).toBe(true);
      expect(Option.isNone(yield* SubscriptionRef.get(supervisor.openingSession!))).toBe(true);

      // A late progress callback from the timed-out replacement must not leak into backoff state.
      const stalePrepared = {
        environmentId,
        label: "SSH Host",
        httpBaseUrl: "http://127.0.0.1:4302",
        socketUrl: "ws://127.0.0.1:4302/ws",
        httpAuthorization: null,
        target: sshTarget,
      };
      yield* lateReportProgress!({
        stage: "synchronizing",
        prepared: stalePrepared,
        session: makeSession(Effect.never),
      });
      const afterLateReport = yield* SubscriptionRef.get(supervisor.state);
      expect(afterLateReport.phase).toBe("backoff");
      expect(Option.isNone(yield* SubscriptionRef.get(supervisor.prepared))).toBe(true);
      expect(Option.isNone(yield* SubscriptionRef.get(supervisor.openingSession!))).toBe(true);
    }),
);
