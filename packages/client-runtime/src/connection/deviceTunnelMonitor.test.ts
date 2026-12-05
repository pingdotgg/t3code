import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import { BearerConnectionProfile, type ConnectionCatalogEntry } from "./catalog.ts";
import type { DeviceTunnelProbeResult } from "./deviceTunnel.ts";
import * as DeviceTunnelMonitor from "./deviceTunnelMonitor.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  ConnectionTransientError,
  type NetworkStatus,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "./model.ts";
import * as EnvironmentRegistry from "./registry.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";

const ENVIRONMENT_ID = EnvironmentId.make("mac-mini");
const SECOND_ENVIRONMENT_ID = EnvironmentId.make("studio");

function makeFixture(environmentId: EnvironmentId, host: string, label: string) {
  const target = new BearerConnectionTarget({
    environmentId,
    label,
    connectionId: "tailnet",
  });
  const entry: ConnectionCatalogEntry = {
    target,
    profile: Option.some(
      new BearerConnectionProfile({
        connectionId: "tailnet",
        environmentId,
        label,
        httpBaseUrl: `http://${host}:3773/`,
        wsBaseUrl: `ws://${host}:3773/`,
      }),
    ),
    enabled: true,
  };
  const prepared = {
    environmentId,
    label,
    httpBaseUrl: `http://${host}:3773/`,
    socketUrl: `ws://${host}:3773/ws`,
    httpAuthorization: null,
    target,
  } satisfies PreparedConnection;
  return { environmentId, entry, prepared };
}

const PRIMARY = makeFixture(ENVIRONMENT_ID, "mac-mini.tail1234.ts.net", "Mac mini");
const SECONDARY = makeFixture(SECOND_ENVIRONMENT_ID, "studio.tail1234.ts.net", "Studio");

const CONNECTED: SupervisorConnectionState = {
  ...AVAILABLE_CONNECTION_STATE,
  desired: true,
  network: "online",
  phase: "connected",
};
const IDLE: SupervisorConnectionState = {
  ...AVAILABLE_CONNECTION_STATE,
  desired: false,
  network: "online",
  phase: "available",
};
const UNANSWERED: SupervisorConnectionState = {
  ...CONNECTED,
  phase: "backoff",
  attempt: 1,
  lastFailure: new ConnectionTransientError({ reason: "timeout", detail: "No answer." }),
};

const makeHarness = Effect.fn("TestDeviceTunnel.makeHarness")(function* (
  answers: ReadonlyArray<DeviceTunnelProbeResult>,
  options?: { readonly includeSecondary?: boolean },
) {
  const fixtures = options?.includeSecondary ? [PRIMARY, SECONDARY] : [PRIMARY];
  const entries = yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(
    new Map(fixtures.map((fixture) => [fixture.environmentId, fixture.entry])),
  );
  const networkStatus = yield* SubscriptionRef.make<NetworkStatus>("online");
  const states = new Map<
    EnvironmentId,
    {
      readonly state: SubscriptionRef.SubscriptionRef<SupervisorConnectionState>;
      readonly prepared: SubscriptionRef.SubscriptionRef<Option.Option<PreparedConnection>>;
      readonly watching: Deferred.Deferred<void>;
      readonly supervisor: EnvironmentSupervisor.EnvironmentSupervisor["Service"];
    }
  >();
  for (const fixture of fixtures) {
    const isPrimary = fixture.environmentId === ENVIRONMENT_ID;
    const state = yield* SubscriptionRef.make(isPrimary ? CONNECTED : IDLE);
    const prepared = yield* SubscriptionRef.make(
      isPrimary ? Option.some<PreparedConnection>(fixture.prepared) : Option.none(),
    );
    const watching = yield* Deferred.make<void>();
    const supervisor = {
      state,
      prepared,
    } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"];
    states.set(fixture.environmentId, { state, prepared, watching, supervisor });
  }

  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    environmentId,
    stream,
  ) => {
    const slot = states.get(environmentId)!;
    return Stream.provideService(
      stream,
      EnvironmentSupervisor.EnvironmentSupervisor,
      slot.supervisor,
    ).pipe(Stream.tap(() => Deferred.succeed(slot.watching, undefined)));
  };
  const registry = EnvironmentRegistry.EnvironmentRegistry.of({
    entries,
    networkStatus,
    followStream,
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const answered = yield* Ref.make(0);
  const primary = states.get(ENVIRONMENT_ID)!;
  /** What the monitor saw when it probed, in order. */
  const requests = yield* Queue.unbounded<{ readonly phase: string; readonly network: string }>();
  const deviceTunnel = yield* DeviceTunnelMonitor.make.pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry),
        DeviceTunnelMonitor.layerProbe({
          request: Effect.gen(function* () {
            const phase = (yield* SubscriptionRef.get(primary.state)).phase;
            yield* Queue.offer(requests, {
              phase,
              network: yield* SubscriptionRef.get(networkStatus),
            });
            return answers[yield* Ref.getAndUpdate(answered, (count) => count + 1)] ?? "answered";
          }),
        }),
      ),
    ),
  );
  const stalledWhen = (predicate: (ids: ReadonlySet<EnvironmentId>) => boolean) =>
    SubscriptionRef.changes(deviceTunnel.stalled).pipe(
      Stream.filter(predicate),
      Stream.runHead,
      Effect.map((ids) => [...Option.getOrThrow(ids)]),
    );
  const ready = Effect.forEach([...states.values()], (slot) => Deferred.await(slot.watching), {
    discard: true,
  });
  // The monitor has seen every environment's current state, so later changes come after it.
  const lose = (environmentId: EnvironmentId = ENVIRONMENT_ID) => {
    const slot = states.get(environmentId)!;
    return ready.pipe(
      Effect.andThen(SubscriptionRef.set(slot.prepared, Option.none())),
      Effect.andThen(SubscriptionRef.set(slot.state, UNANSWERED)),
    );
  };
  const reconnect = (environmentId: EnvironmentId = ENVIRONMENT_ID) => {
    const fixture = fixtures.find((candidate) => candidate.environmentId === environmentId)!;
    const slot = states.get(environmentId)!;
    return Effect.all([
      SubscriptionRef.set(slot.prepared, Option.some<PreparedConnection>(fixture.prepared)),
      SubscriptionRef.set(slot.state, CONNECTED),
    ]);
  };
  return {
    ready,
    requests,
    stalled: deviceTunnel.stalled,
    stalledWhen,
    lose,
    reconnect,
    state: primary.state,
    networkStatus,
  };
});

const BACKOFF_ONLINE = { phase: "backoff", network: "online" };

describe("DeviceTunnelMonitor", () => {
  it.effect("probes once per eligible period (even past two minutes) and names the stall", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(["silent", "silent", "answered"]);
      // Staying connected longer than the 30-minute window must still count as live when it drops.
      yield* harness.ready;
      yield* TestClock.adjust("1 hour");
      yield* harness.lose();
      // A probe made while the Tailscale session worked would be first in line.
      expect(yield* Queue.take(harness.requests)).toEqual(BACKOFF_ONLINE);
      yield* TestClock.adjust("5 seconds");
      expect(yield* Queue.take(harness.requests)).toEqual(BACKOFF_ONLINE);
      expect(yield* harness.stalledWhen((ids) => ids.size > 0)).toEqual([ENVIRONMENT_ID]);

      // Staying eligible past two minutes with ongoing retries must not probe again.
      yield* SubscriptionRef.set(harness.state, { ...UNANSWERED, attempt: 2 });
      yield* TestClock.adjust("10 minutes");
      expect(yield* Queue.size(harness.requests)).toBe(0);

      // Reconnecting clears the claim without another probe.
      yield* harness.reconnect();
      expect(yield* harness.stalledWhen((ids) => ids.size === 0)).toEqual([]);
      expect(yield* Queue.size(harness.requests)).toBe(0);

      // Dropping again right after recovery must probe freshly rather than reusing the old stall.
      yield* TestClock.adjust("10 seconds");
      yield* harness.lose();
      expect(yield* Queue.take(harness.requests)).toEqual(BACKOFF_ONLINE);
      yield* TestClock.adjust("10 seconds");
      expect(yield* Queue.size(harness.requests)).toBe(0);
      expect(yield* harness.stalledWhen(() => true)).toEqual([]);
    }),
  );

  it.effect("keeps one probe round across suspect ID churn during the five-second gap", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(["silent", "silent"], { includeSecondary: true });
      yield* harness.ready;
      yield* harness.lose(ENVIRONMENT_ID);
      expect(yield* Queue.take(harness.requests)).toEqual(BACKOFF_ONLINE);

      // A second environment fails during the 5-second gap: no extra probe, both IDs reported.
      yield* TestClock.adjust("2 seconds");
      yield* harness.lose(SECOND_ENVIRONMENT_ID);
      yield* TestClock.adjust("3 seconds");
      expect(yield* Queue.take(harness.requests)).toEqual(BACKOFF_ONLINE);
      expect(yield* harness.stalledWhen((ids) => ids.size === 2)).toEqual([
        ENVIRONMENT_ID,
        SECOND_ENVIRONMENT_ID,
      ]);
      yield* TestClock.adjust("5 minutes");
      expect(yield* Queue.size(harness.requests)).toBe(0);
    }),
  );

  it.effect("clears a published stall at liveness expiry without another observation", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(["silent", "silent"]);
      yield* harness.ready;
      yield* harness.lose();
      expect(yield* Queue.take(harness.requests)).toEqual(BACKOFF_ONLINE);
      yield* TestClock.adjust("5 seconds");
      expect(yield* Queue.take(harness.requests)).toEqual(BACKOFF_ONLINE);
      expect(yield* harness.stalledWhen((ids) => ids.size > 0)).toEqual([ENVIRONMENT_ID]);

      // Silence must not extend the 30-minute liveness window; expiry clears the diagnosis itself.
      yield* TestClock.adjust("30 minutes");
      expect(yield* harness.stalledWhen((ids) => ids.size === 0)).toEqual([]);
      expect(yield* Queue.size(harness.requests)).toBe(0);
    }),
  );

  it.effect(
    "skips the second probe if the liveness window expires during the five-second gap",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness(["answered", "silent", "silent"]);
        yield* harness.ready;
        // First drop gets an answer at t = 0, deterministically stamping tunnelSeenAt = 0.
        yield* harness.lose();
        expect(yield* Queue.take(harness.requests)).toEqual(BACKOFF_ONLINE);
        yield* SubscriptionRef.set(harness.networkStatus, "offline");
        // Come back online 2 seconds before the 30-minute liveness window expires.
        yield* TestClock.adjust("29 minutes");
        yield* TestClock.adjust("58 seconds");
        yield* SubscriptionRef.set(harness.networkStatus, "online");
        expect(yield* Queue.take(harness.requests)).toEqual(BACKOFF_ONLINE);

        yield* TestClock.adjust("5 seconds");
        expect(yield* Queue.size(harness.requests)).toBe(0);
        expect([...(yield* SubscriptionRef.get(harness.stalled))]).toEqual([]);
      }),
  );

  it.effect("lets one answer veto the claim, as when the host is simply off", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(["answered"]);
      yield* harness.ready;
      yield* TestClock.adjust("1 minute");
      yield* harness.lose();
      expect(yield* Queue.take(harness.requests)).toEqual(BACKOFF_ONLINE);
      yield* TestClock.adjust("10 seconds");
      expect(yield* Queue.size(harness.requests)).toBe(0);
      expect(yield* harness.stalledWhen(() => true)).toEqual([]);
    }),
  );

  it.effect("waits for this device to be online before probing", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(["silent", "silent"]);
      yield* harness.ready;
      yield* TestClock.adjust("1 minute");
      yield* SubscriptionRef.set(harness.networkStatus, "offline");
      yield* harness.lose();
      yield* TestClock.adjust("10 minutes");
      yield* SubscriptionRef.set(harness.networkStatus, "online");
      expect(yield* Queue.take(harness.requests)).toEqual(BACKOFF_ONLINE);
    }),
  );
});
