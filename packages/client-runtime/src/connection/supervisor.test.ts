import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";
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
import { BearerConnectionProfile, type ConnectionCatalogEntry } from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionDriver from "./driver.ts";
import {
  BearerConnectionTarget,
  ConnectionTransientError,
  RelayConnectionTarget,
} from "./model.ts";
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

describe("wakeups classification", () => {
  it("classifies background durations and never resubscribes healthy sockets on wakeup", () => {
    expect(ConnectionWakeups.DEFAULT_LONG_BACKGROUND_THRESHOLD_MS).toBe(10_000);
    expect(ConnectionWakeups.classifyApplicationActiveWakeup(null)).toBe("application-active");
    expect(ConnectionWakeups.classifyApplicationActiveWakeup(0)).toBe("application-active-probe");
    expect(ConnectionWakeups.classifyApplicationActiveWakeup(9_999)).toBe(
      "application-active-probe",
    );
    expect(ConnectionWakeups.classifyApplicationActiveWakeup(10_000)).toBe(
      "application-active-long",
    );
    expect(ConnectionWakeups.classifyApplicationActiveWakeup(-5)).toBe("application-active-probe");
    expect(
      ConnectionWakeups.classifyApplicationActiveWakeup(500, { shortWakeup: "application-active" }),
    ).toBe("application-active");
    expect(ConnectionWakeups.shouldResubscribeAfterWakeup("application-active")).toBe(false);
    expect(ConnectionWakeups.shouldResubscribeAfterWakeup("application-active-probe")).toBe(false);
    expect(ConnectionWakeups.shouldResubscribeAfterWakeup("application-active-long")).toBe(false);
  });
});

const DIRECT_TARGET = new BearerConnectionTarget({
  environmentId,
  label: "Host",
  connectionId: "bearer:direct-1",
});

const DIRECT_ENTRY: ConnectionCatalogEntry = {
  target: DIRECT_TARGET,
  profile: Option.some(
    new BearerConnectionProfile({
      connectionId: DIRECT_TARGET.connectionId,
      environmentId,
      label: "Host",
      httpBaseUrl: "http://192.168.1.40:3773/",
      wsBaseUrl: "ws://192.168.1.40:3773/",
    }),
  ),
  enabled: true,
};

describe("supervisor reconnect latency and disposal", () => {
  it.effect(
    "retries immediately on first direct live drop without skipping step 0 backoff if retry fails",
    () =>
      Effect.gen(function* () {
        const dropFirst = yield* Deferred.make<never, ConnectionTransientError>();
        const retryStarted = yield* Deferred.make<void>();
        let dials = 0;

        const dependencies = Layer.mergeAll(
          Layer.succeed(
            Connectivity.Connectivity,
            Connectivity.Connectivity.of({
              status: Effect.succeed("online"),
              changes: Stream.never,
            }),
          ),
          Layer.succeed(
            ConnectionWakeups.ConnectionWakeups,
            ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.never }),
          ),
          Layer.succeed(
            ConnectionDriver.ConnectionDriver,
            ConnectionDriver.ConnectionDriver.of({
              connect: () =>
                Effect.gen(function* () {
                  dials += 1;
                  if (dials === 2) {
                    yield* Deferred.succeed(retryStarted, undefined);
                    return yield* new ConnectionTransientError({
                      reason: "transport",
                      detail: "immediate retry failed",
                    });
                  }
                  return {
                    prepared: {
                      environmentId,
                      label: "Host",
                      httpBaseUrl: "http://192.168.1.40:3773/",
                      socketUrl: "ws://192.168.1.40:3773/ws",
                      httpAuthorization: null,
                      target: DIRECT_TARGET,
                    },
                    session: {
                      client: {} as WsRpcProtocolClient,
                      initialConfig: Effect.never,
                      subscribeServerConfig: () => Stream.never,
                      ready: Effect.void,
                      probe: Effect.void,
                      inboundFrames: Effect.succeed(0),
                      awaitingReply: Effect.succeed(false),
                      closed: dials === 1 ? Deferred.await(dropFirst) : Effect.never,
                    },
                    refusedRouteIds: [],
                  };
                }),
              preflight: () => Effect.succeed("silent"),
              checkHost: () => Effect.succeed("unchecked"),
            }),
          ),
        );

        const supervisor = yield* EnvironmentSupervisor.make(DIRECT_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(dependencies));

        yield* SubscriptionRef.changes(supervisor.state).pipe(
          Stream.filter((s) => s.phase === "connected" && s.generation === 1),
          Stream.runHead,
        );

        // First live drop retries at 0 ms without advancing TestClock.
        yield* Deferred.fail(
          dropFirst,
          new ConnectionTransientError({ reason: "transport", detail: "dropped" }),
        );
        yield* Deferred.await(retryStarted);

        const backoff = Option.getOrThrow(
          yield* SubscriptionRef.changes(supervisor.state).pipe(
            Stream.filter((s) => s.phase === "backoff"),
            Stream.runHead,
          ),
        );
        // Step 0 backoff is 1,000-2,000 ms (never skipped to step 1's 2,000-4,000 ms).
        expect(backoff.retryAt).not.toBeNull();
        expect(backoff.retryAt!).toBeGreaterThanOrEqual(1_000);
        expect(backoff.retryAt!).toBeLessThanOrEqual(2_000);
      }),
  );

  it.effect(
    "detaches slow dead-socket Scope.close on involuntary reconnect and awaits it on explicit disconnect",
    () =>
      Effect.gen(function* () {
        const dropFirst = yield* Deferred.make<never, ConnectionTransientError>();
        const releaseFirstClose = yield* Deferred.make<void>();
        const firstCloseStarted = yield* Deferred.make<void>();
        const secondCloseStarted = yield* Deferred.make<void>();
        const releaseSecondClose = yield* Deferred.make<void>();
        let dials = 0;

        const dependencies = Layer.mergeAll(
          Layer.succeed(
            Connectivity.Connectivity,
            Connectivity.Connectivity.of({
              status: Effect.succeed("online"),
              changes: Stream.never,
            }),
          ),
          Layer.succeed(
            ConnectionWakeups.ConnectionWakeups,
            ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.never }),
          ),
          Layer.succeed(
            ConnectionDriver.ConnectionDriver,
            ConnectionDriver.ConnectionDriver.of({
              connect: () =>
                Effect.gen(function* () {
                  dials += 1;
                  const dial = dials;
                  yield* Effect.addFinalizer(() =>
                    dial === 1
                      ? Deferred.succeed(firstCloseStarted, undefined).pipe(
                          Effect.andThen(Deferred.await(releaseFirstClose)),
                        )
                      : Deferred.succeed(secondCloseStarted, undefined).pipe(
                          Effect.andThen(Deferred.await(releaseSecondClose)),
                        ),
                  );
                  return {
                    prepared: {
                      environmentId,
                      label: "Host",
                      httpBaseUrl: "http://192.168.1.40:3773/",
                      socketUrl: "ws://192.168.1.40:3773/ws",
                      httpAuthorization: null,
                      target: DIRECT_TARGET,
                    },
                    session: {
                      client: {} as WsRpcProtocolClient,
                      initialConfig: Effect.never,
                      subscribeServerConfig: () => Stream.never,
                      ready: Effect.void,
                      probe: Effect.void,
                      inboundFrames: Effect.succeed(0),
                      awaitingReply: Effect.succeed(false),
                      closed: dial === 1 ? Deferred.await(dropFirst) : Effect.never,
                    },
                    refusedRouteIds: [],
                  };
                }),
              preflight: () => Effect.succeed("silent"),
              checkHost: () => Effect.succeed("unchecked"),
            }),
          ),
        );

        const supervisor = yield* EnvironmentSupervisor.make(DIRECT_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(dependencies));

        yield* SubscriptionRef.changes(supervisor.state).pipe(
          Stream.filter((s) => s.phase === "connected" && s.generation === 1),
          Stream.runHead,
        );

        yield* Deferred.fail(
          dropFirst,
          new ConnectionTransientError({ reason: "transport", detail: "dropped" }),
        );
        yield* Deferred.await(firstCloseStarted);
        // Generation 2 connects even while generation 1's slow close is still pending.
        yield* SubscriptionRef.changes(supervisor.state).pipe(
          Stream.filter((s) => s.phase === "connected" && s.generation === 2),
          Stream.runHead,
        );

        // Explicit disconnect must await all pending detached closes before publishing "available".
        const awaitAvailable = yield* SubscriptionRef.changes(supervisor.state).pipe(
          Stream.filter((s) => s.phase === "available"),
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* supervisor.disconnect;
        yield* Deferred.await(secondCloseStarted);
        yield* Deferred.succeed(releaseSecondClose, undefined);
        yield* Effect.yieldNow;
        expect(awaitAvailable.pollUnsafe()).toBeUndefined();

        yield* Deferred.succeed(releaseFirstClose, undefined);
        yield* Fiber.join(awaitAvailable);
      }),
  );

  it.effect(
    "starts long-resume replacement at 0 ms and interrupts stalled establishment on network-changed after 50 ms floor",
    () =>
      Effect.gen(function* () {
        const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
        const probed = yield* Deferred.make<void>();
        const replacementStarted = yield* Deferred.make<void>();
        const releaseSecondDial = yield* Deferred.make<void>();
        const thirdDialStarted = yield* Deferred.make<void>();
        let dials = 0;

        const dependencies = Layer.mergeAll(
          Layer.succeed(
            Connectivity.Connectivity,
            Connectivity.Connectivity.of({
              status: Effect.succeed("online"),
              changes: Stream.never,
            }),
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
                  if (dials === 2) {
                    yield* Deferred.succeed(replacementStarted, undefined);
                    yield* Deferred.await(releaseSecondDial);
                  }
                  if (dials === 3) {
                    yield* Deferred.succeed(thirdDialStarted, undefined);
                  }
                  return {
                    prepared: {
                      environmentId,
                      label: "Host",
                      httpBaseUrl: "http://192.168.1.40:3773/",
                      socketUrl: "ws://192.168.1.40:3773/ws",
                      httpAuthorization: null,
                      target: DIRECT_TARGET,
                    },
                    session: {
                      client: {} as WsRpcProtocolClient,
                      initialConfig: Effect.never,
                      subscribeServerConfig: () => Stream.never,
                      ready: Effect.void,
                      probe: Deferred.succeed(probed, undefined).pipe(Effect.andThen(Effect.never)),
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

        const supervisor = yield* EnvironmentSupervisor.make(DIRECT_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(dependencies));

        yield* SubscriptionRef.changes(supervisor.state).pipe(
          Stream.filter((s) => s.phase === "connected" && s.generation === 1),
          Stream.runHead,
        );

        // Long resume starts speculative replacement at 0 ms without advancing TestClock.
        yield* Queue.offer(wakeups, "application-active-long");
        yield* Deferred.await(probed);
        yield* Deferred.await(replacementStarted);

        // Let the long-resume probe time out so the supervisor enters connecting on dial 2,
        // then fire network-changed twice to verify 50 ms coalesced interrupt -> dial 3.
        yield* TestClock.adjust("1500 millis");
        yield* SubscriptionRef.changes(supervisor.state).pipe(
          Stream.filter((s) => s.phase === "connecting"),
          Stream.runHead,
        );
        yield* Queue.offer(wakeups, "network-changed");
        yield* Queue.offer(wakeups, "network-changed");
        yield* TestClock.adjust("50 millis");
        yield* Deferred.await(thirdDialStarted);
        yield* SubscriptionRef.changes(supervisor.state).pipe(
          Stream.filter((s) => s.phase === "connected" && s.generation === 2),
          Stream.runHead,
        );
      }),
  );

  it.effect(
    "uses event-driven awaitInboundFrameAfter in silent-socket detection without 100 ms polling",
    () =>
      Effect.gen(function* () {
        const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
        const probed = yield* Deferred.make<void>();
        const checkHostStarted = yield* Deferred.make<void>();
        const checkHostInterrupted = yield* Deferred.make<void>();
        const inboundFrameArrived = yield* Deferred.make<void>();
        const finishProbe = yield* Deferred.make<void>();
        let frames = 0;
        let dials = 0;
        let hostChecks = 0;

        const dependencies = Layer.mergeAll(
          Layer.succeed(
            Connectivity.Connectivity,
            Connectivity.Connectivity.of({
              status: Effect.succeed("online"),
              changes: Stream.never,
            }),
          ),
          Layer.succeed(
            ConnectionWakeups.ConnectionWakeups,
            ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.fromQueue(wakeups) }),
          ),
          Layer.succeed(
            ConnectionDriver.ConnectionDriver,
            ConnectionDriver.ConnectionDriver.of({
              connect: () => {
                dials += 1;
                if (dials > 1) return Effect.never;
                return Effect.succeed({
                  prepared: {
                    environmentId,
                    label: "Host",
                    httpBaseUrl: "http://192.168.1.40:3773/",
                    socketUrl: "ws://192.168.1.40:3773/ws",
                    httpAuthorization: null,
                    target: DIRECT_TARGET,
                  },
                  session: {
                    client: {} as WsRpcProtocolClient,
                    initialConfig: Effect.succeed(
                      {} as Effect.Success<
                        ConnectionDriver.EnvironmentConnectionLease["session"]["initialConfig"]
                      >,
                    ),
                    subscribeServerConfig: () => Stream.never,
                    ready: Effect.void,
                    probe: Deferred.succeed(probed, undefined).pipe(
                      Effect.andThen(Deferred.await(finishProbe)),
                    ),
                    inboundFrames: Effect.sync(() => frames),
                    awaitInboundFrameAfter: (afterFrame) =>
                      Effect.suspend(() =>
                        frames > afterFrame ? Effect.void : Deferred.await(inboundFrameArrived),
                      ),
                    awaitingReply: Effect.succeed(false),
                    closed: Effect.never,
                  } as ConnectionDriver.EnvironmentConnectionLease["session"],
                  refusedRouteIds: [],
                });
              },
              preflight: () => Effect.succeed("silent"),
              checkHost: () =>
                Effect.suspend(() => {
                  hostChecks += 1;
                  // Call 1 is the plain-HTTP pool-bust at 40 ms; call 2 is awaitSilentSocket at 500 ms.
                  return hostChecks >= 2
                    ? Deferred.succeed(checkHostStarted, undefined).pipe(
                        Effect.andThen(Effect.never),
                        Effect.onInterrupt(() => Deferred.succeed(checkHostInterrupted, undefined)),
                      )
                    : Effect.never;
                }),
            }),
          ),
        );

        const supervisor = yield* EnvironmentSupervisor.make(DIRECT_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(dependencies));

        yield* SubscriptionRef.changes(supervisor.state).pipe(
          Stream.filter((s) => s.phase === "connected" && s.generation === 1),
          Stream.runHead,
        );

        yield* Queue.offer(wakeups, "application-active-probe");
        yield* Deferred.await(probed);
        yield* TestClock.adjust("500 millis");
        yield* Deferred.await(checkHostStarted);

        // Deliver a frame without advancing TestClock; awaitInboundFrame interrupts checkHost at 0 ms.
        frames += 1;
        yield* Deferred.succeed(inboundFrameArrived, undefined);
        yield* Deferred.await(checkHostInterrupted);
        yield* Deferred.succeed(finishProbe, undefined);
        yield* SubscriptionRef.changes(supervisor.state).pipe(
          Stream.filter((s) => s.confirmedResumes === 1),
          Stream.runHead,
        );
        expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(1);
      }),
  );

  it.effect(
    "gates network-changed establishment interrupts and backoff wakeups to one accelerated retry so flapping interfaces still hit exponential backoff",
    () =>
      Effect.gen(function* () {
        const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
        const dialStarted = yield* Queue.unbounded<number>();
        let dials = 0;

        const dependencies = Layer.mergeAll(
          Layer.succeed(
            Connectivity.Connectivity,
            Connectivity.Connectivity.of({
              status: Effect.succeed("online"),
              changes: Stream.never,
            }),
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
                  yield* Queue.offer(dialStarted, dial);
                  // Every dial takes 200 ms (> 50 ms floor) then fails transiently.
                  yield* Effect.sleep("200 millis");
                  return yield* new ConnectionTransientError({
                    reason: "transport",
                    detail: `dial ${dial} failed`,
                  });
                }),
              preflight: () => Effect.succeed("silent"),
              checkHost: () => Effect.succeed("unchecked"),
            }),
          ),
        );

        const supervisor = yield* EnvironmentSupervisor.make(DIRECT_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(dependencies));

        // Dial 1 starts, then first network-changed interrupts it after 50 ms floor -> Dial 2.
        expect(yield* Queue.take(dialStarted)).toBe(1);
        yield* Queue.offer(wakeups, "network-changed");
        yield* TestClock.adjust("50 millis");
        expect(yield* Queue.take(dialStarted)).toBe(2);

        // Second network-changed during Dial 2 must NOT interrupt Dial 2 (at most 1 accelerated retry).
        yield* Queue.offer(wakeups, "network-changed");
        yield* TestClock.adjust("100 millis");
        expect(dials).toBe(2);

        // Dial 2 completes its 200 ms and enters backoff; flapping network-changed must NOT cut backoff short.
        yield* TestClock.adjust("100 millis");
        const firstBackoff = Option.getOrThrow(
          yield* SubscriptionRef.changes(supervisor.state).pipe(
            Stream.filter((s) => s.phase === "backoff"),
            Stream.runHead,
          ),
        );
        expect(firstBackoff.retryAt).not.toBeNull();
        yield* Queue.offer(wakeups, "network-changed");
        yield* Queue.offer(wakeups, "network-changed");
        yield* TestClock.adjust("500 millis");
        expect(dials).toBe(2);
        expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("backoff");

        // After full step 0 backoff elapses, Dial 3 runs, fails, and hits step 1 backoff (2,000-4,000 ms).
        yield* TestClock.adjust("2 seconds");
        expect(yield* Queue.take(dialStarted)).toBe(3);
        yield* Queue.offer(wakeups, "network-changed");
        yield* TestClock.adjust("200 millis");
        const secondBackoff = Option.getOrThrow(
          yield* SubscriptionRef.changes(supervisor.state).pipe(
            Stream.filter((s) => s.phase === "backoff" && s.attempt >= 2),
            Stream.runHead,
          ),
        );
        expect(secondBackoff.retryAt).not.toBeNull();
        expect(dials).toBe(3);
      }),
  );

  it.effect(
    "preserves routeCooldowns across repeated network-changed wakeups and clears them on offline->online or retryNow",
    () =>
      Effect.gen(function* () {
        const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
        const networkChanges = yield* Queue.unbounded<"online" | "offline">();
        const dropLan = yield* Deferred.make<never, ConnectionTransientError>();
        const observedCooledDown: Array<ReadonlySet<string> | undefined> = [];
        let connectCalls = 0;

        const dependencies = Layer.mergeAll(
          Layer.succeed(
            Connectivity.Connectivity,
            Connectivity.Connectivity.of({
              status: Effect.succeed("online"),
              changes: Stream.fromQueue(networkChanges),
            }),
          ),
          Layer.succeed(
            ConnectionWakeups.ConnectionWakeups,
            ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.fromQueue(wakeups) }),
          ),
          Layer.succeed(
            ConnectionDriver.ConnectionDriver,
            ConnectionDriver.ConnectionDriver.of({
              connect: (_entry, _reportProgress, options) =>
                Effect.gen(function* () {
                  connectCalls += 1;
                  observedCooledDown.push(options?.cooledDownRouteIds);
                  if (connectCalls === 1) {
                    return yield* new ConnectionTransientError({
                      reason: "transport",
                      detail: "initial miss",
                    });
                  }
                  if (connectCalls === 2) {
                    return {
                      prepared: {
                        environmentId,
                        label: "Host",
                        httpBaseUrl: "https://old.example.test/",
                        socketUrl: "wss://old.example.test/ws",
                        httpAuthorization: null,
                        target: LEARNED,
                      },
                      session: {
                        client: {} as WsRpcProtocolClient,
                        initialConfig: Effect.never,
                        subscribeServerConfig: () => Stream.never,
                        ready: Effect.void,
                        probe: Effect.void,
                        inboundFrames: Effect.succeed(0),
                        awaitingReply: Effect.succeed(false),
                        closed: Deferred.await(dropLan),
                      },
                      refusedRouteIds: [],
                    };
                  }
                  return yield* new ConnectionTransientError({
                    reason: "transport",
                    detail: "still failing",
                  });
                }),
              preflight: () => Effect.succeed("silent"),
              checkHost: () => Effect.succeed("unchecked"),
            }),
          ),
        );

        const supervisor = yield* EnvironmentSupervisor.make(LEARNED_THEN_RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(dependencies));

        // Attempt 1 fails -> advance past backoff -> Attempt 2 connects on LEARNED then drops before stabilizing, cooling LEARNED down.
        yield* SubscriptionRef.changes(supervisor.state).pipe(
          Stream.filter((s) => s.phase === "backoff"),
          Stream.runHead,
        );
        yield* TestClock.adjust("2500 millis");
        yield* SubscriptionRef.changes(supervisor.state).pipe(
          Stream.filter((s) => s.phase === "connected" && s.generation === 1),
          Stream.runHead,
        );
        yield* Deferred.fail(
          dropLan,
          new ConnectionTransientError({ reason: "transport", detail: "flaky route dropped" }),
        );
        yield* SubscriptionRef.changes(supervisor.state).pipe(
          Stream.filter((s) => s.phase === "backoff"),
          Stream.runHead,
        );

        // Firing network-changed must NOT clear routeCooldowns for LEARNED.
        yield* Queue.offer(wakeups, "network-changed");
        yield* TestClock.adjust("5 seconds");
        expect(observedCooledDown.at(-1)?.has(connectionRouteId(LEARNED))).toBe(true);

        // Genuine offline -> online clears routeCooldowns.
        yield* Queue.offer(networkChanges, "offline");
        yield* SubscriptionRef.changes(supervisor.state).pipe(
          Stream.filter((s) => s.phase === "offline"),
          Stream.runHead,
        );
        const countBeforeOnline = observedCooledDown.length;
        yield* Queue.offer(networkChanges, "online");
        yield* SubscriptionRef.changes(supervisor.state).pipe(
          Stream.filter((s) => s.phase === "backoff"),
          Stream.runHead,
        );
        expect(observedCooledDown.length).toBeGreaterThan(countBeforeOnline);
        expect(observedCooledDown.at(-1)?.has(connectionRouteId(LEARNED)) ?? false).toBe(false);
      }),
  );
});
