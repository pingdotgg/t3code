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
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { makeFakeHost } from "../../testkit/FakeHost.ts";
import {
  managedRelayCredentialWakeups,
  setManagedRelaySession,
} from "../relay/managedRelayState.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import { BearerConnectionProfile, type ConnectionCatalogEntry } from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionDriver from "./driver.ts";
import {
  BearerConnectionTarget,
  RelayConnectionTarget,
  ConnectionTransientError,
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

it.effect.each(["dial", "handover", "publication"] as const)(
  "keeps the surviving session when the other connection is lost during %s",
  (during) =>
    Effect.gen(function* () {
      const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
      const lost = yield* Deferred.make<never, ConnectionTransientError>();
      const probed = yield* Deferred.make<void>();
      const replacementDialing = yield* Deferred.make<void>();
      const finishReplacement = yield* Deferred.make<void>();
      const redialing = yield* Deferred.make<void>();
      const allowRedial = yield* Deferred.make<void>();
      const checking = yield* Deferred.make<void>();
      const originalClosed = yield* Deferred.make<void>();
      const fallbackClosed = yield* Deferred.make<void>();
      const host = yield* makeFakeHost({
        environmentId,
        httpBaseUrl: "https://host.example.test",
      });
      let withdraw = Effect.void;
      let checks = 0;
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
                if (dial <= 2) {
                  yield* Effect.addFinalizer(() =>
                    Deferred.succeed(dial === 1 ? originalClosed : fallbackClosed, undefined),
                  );
                }
                if (dial === 3) {
                  yield* Deferred.succeed(redialing, undefined);
                  yield* Deferred.await(allowRedial);
                }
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
                    initialConfig: Effect.succeed(host.serverConfig),
                    subscribeServerConfig: () => Stream.never,
                    ready: Effect.void,
                    probe: Deferred.succeed(probed, undefined).pipe(Effect.andThen(Effect.never)),
                    socketOpened: Effect.void,
                    inboundFrames: Effect.succeed(0),
                    awaitingReply: Effect.succeed(false),
                    closed: dial === 1 ? Deferred.await(lost) : Effect.never,
                  },
                  refusedRouteIds: [],
                };
              }),
            preflight: () => Effect.succeed(during === "publication" ? "ready" : "silent"),
            checkHost: () =>
              Effect.suspend(() => {
                // The resume dial checks first. Withdraw during cancellation of the
                // live socket's in-flight host check, after the fallback is ready.
                if (during !== "handover" || ++checks !== 2)
                  return Effect.succeed("unchecked" as const);
                return Deferred.succeed(checking, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() => withdraw),
                );
              }),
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
      const original = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
      if (during === "publication") {
        yield* Deferred.await(replacementDialing);
        // Pause the final state update after the new session is visible.
        yield* SubscriptionRef.updateEffect(supervisor.state, (state) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(finishReplacement, undefined);
            yield* SubscriptionRef.changes(supervisor.session).pipe(
              Stream.filter((value) => Option.isSome(value) && value.value !== original),
              Stream.runHead,
            );
            yield* Deferred.fail(
              lost,
              new ConnectionTransientError({ reason: "transport", detail: "relay closed" }),
            );
            yield* TestClock.adjust("0 millis");
            return state;
          }),
        );
        yield* Deferred.await(originalClosed);
        yield* TestClock.adjust("0 millis");
        expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("connected");
        expect(yield* Deferred.isDone(fallbackClosed)).toBe(false);
        const active = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared));
        expect(connectionRouteId(active.target)).toBe(connectionRouteId(LEARNED));
        expect(dials).toBe(2);
        return;
      }
      yield* Queue.offer(wakeups, "application-active-probe");
      yield* Deferred.await(probed);
      yield* TestClock.adjust("150 millis");
      yield* Deferred.await(replacementDialing);

      withdraw = supervisor.updateEntry!(RELAY_ENTRY);
      if (during === "dial") {
        yield* withdraw;
      } else {
        yield* TestClock.adjust("350 millis");
        yield* Deferred.await(checking);
      }
      yield* Deferred.succeed(finishReplacement, undefined);
      yield* Deferred.await(redialing);
      yield* Deferred.await(fallbackClosed);
      expect(yield* Deferred.isDone(originalClosed)).toBe(false);
      expect(Option.getOrUndefined(yield* SubscriptionRef.get(supervisor.session))).toBe(original);
      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("connected");
      yield* Deferred.succeed(allowRedial, undefined);
      yield* connected(2);
      yield* Deferred.await(originalClosed);
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session))).not.toBe(original);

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

it.effect("an attempt keeps going when the account loads and restarts when it changes", () =>
  Effect.gen(function* () {
    const registry = AtomRegistry.make();
    const signIn = (accountId: string) =>
      setManagedRelaySession(registry, { accountId, readClerkToken: async () => null });
    const dials = yield* Queue.unbounded<number>();
    let dialed = 0;
    let missesAccount = true;

    const dependencies = Layer.mergeAll(
      Layer.succeed(
        Connectivity.Connectivity,
        Connectivity.Connectivity.of({ status: Effect.succeed("online"), changes: Stream.never }),
      ),
      Layer.succeed(
        ConnectionWakeups.ConnectionWakeups,
        ConnectionWakeups.ConnectionWakeups.of({
          changes: managedRelayCredentialWakeups(registry),
        }),
      ),
      Layer.succeed(
        ConnectionDriver.ConnectionDriver,
        ConnectionDriver.ConnectionDriver.of({
          connect: (_entry, _progress, options) => {
            if (missesAccount) {
              options?.onRouteFailure?.(
                new ConnectionTransientError({ reason: "session-pending", detail: "No account." }),
              );
            }
            return Queue.offer(dials, ++dialed).pipe(Effect.andThen(Effect.never));
          },
          preflight: () => Effect.succeed("silent"),
          checkHost: () => Effect.succeed("unchecked"),
        }),
      ),
    );
    yield* EnvironmentSupervisor.make(LEARNED_THEN_RELAY_ENTRY, { initiallyDesired: true }).pipe(
      Effect.provide(dependencies),
    );
    expect(yield* Queue.take(dials)).toBe(1);

    // The relay route failed for lack of the account, so the attempt starts over with it.
    missesAccount = false;
    signIn("account-1");
    yield* TestClock.adjust("1 second");
    expect(yield* Queue.take(dials)).toBe(2);

    // Every route has what it needs: loading an account again leaves the attempt alone.
    setManagedRelaySession(registry, null);
    yield* TestClock.adjust("1 second");
    expect(yield* Queue.take(dials)).toBe(3);
    signIn("account-1");
    yield* TestClock.adjust("1 second");
    expect(dialed).toBe(3);

    signIn("account-2");
    yield* TestClock.adjust("1 second");
    expect(yield* Queue.take(dials)).toBe(4);
  }),
);

it.effect("signing out ends a direct session that signed in through T3 Connect", () =>
  Effect.gen(function* () {
    const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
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
          connect: () => {
            dials += 1;
            if (dials > 1) return Effect.never;
            return Effect.succeed({
              prepared: {
                environmentId,
                label: "Host",
                httpBaseUrl: "https://old.example.test",
                socketUrl: "wss://old.example.test/ws",
                httpAuthorization: null,
                target: LEARNED,
              },
              session: {
                client: {} as WsRpcProtocolClient,
                initialConfig: Effect.never,
                subscribeServerConfig: () => Stream.never,
                ready: Effect.void,
                probe: Effect.never,
                socketOpened: Effect.void,
                inboundFrames: Effect.succeed(0),
                awaitingReply: Effect.succeed(false),
                closed: Effect.never,
              },
              refusedRouteIds: [],
            });
          },
          preflight: () => Effect.succeed("silent"),
          checkHost: () => Effect.succeed("unchecked"),
        }),
      ),
    );
    const supervisor = yield* EnvironmentSupervisor.make(LEARNED_THEN_RELAY_ENTRY, {
      initiallyDesired: true,
    }).pipe(Effect.provide(dependencies));
    yield* SubscriptionRef.changes(supervisor.state).pipe(
      Stream.filter((state) => state.phase === "connected"),
      Stream.runHead,
    );

    yield* Queue.offer(wakeups, "credentials-changed");
    yield* TestClock.adjust("1 second");
    expect(Option.isNone(yield* SubscriptionRef.get(supervisor.session))).toBe(true);
    expect(dials).toBe(2);
  }),
);
