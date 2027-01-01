import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { FakeWebSocket } from "../testkit/FakeHost.ts";
import * as Story from "../testkit/story/Story.ts";

interface RoutingBenchmarkMetric {
  readonly id: string;
  readonly label: string;
  readonly unit: "ms" | "count";
  readonly observed: number;
  readonly ceiling: number;
}

const ROUTING_CEILINGS = {
  // A network change dials a replacement at once, so neither waits for the old socket's probe
  // (3s on a LAN, 15s on a tailnet). The relay also waits out the tailnet's 500ms head start.
  "failover-lan-to-tailnet-ms": 700,
  "failover-tailnet-to-relay-ms": 1_200,
  // Saved order waits for a silent route's full check before moving on.
  "failover-lan-to-tailnet-saved-ms": 4_000,
  "failover-tailnet-to-relay-saved-ms": 4_000,
  "recover-relay-to-tailnet-ms": 5_500,
  "failover-open-sockets": 1,
  "flapping-lan-drops-in-10m": 2,
  "refused-lan-http-requests-in-30m": 15,
  "silent-lan-tailnet-http-probes-in-30m": 10,
  "relay-refused-dead-direct-attempt-ms": 6_000,
  "relay-refused-dead-direct-http-probes": 4,
  "mobile-long-resume-dead-socket-ms": 1_500,
  "mobile-long-resume-open-sockets": 1,
  "cold-start-remembered-route-ms": 150,
  "cold-start-dual-lan-same-tier-ms": 150,
  "reconnect-silent-lan-answering-tailnet-ms": 500,
  "disposal-open-sockets-after-disable": 0,
  "disposal-idle-requests-in-5m": 0,
} as const;

function formatValue(value: number, unit: "ms" | "count"): string {
  return unit === "ms" ? `${value.toLocaleString("en-US")} ms` : value.toLocaleString("en-US");
}

function renderMarkdownReport(metrics: ReadonlyArray<RoutingBenchmarkMetric>): string {
  const lines = [
    "### Client multi-route failover, anti-flapping & connection hygiene",
    "",
    "| Metric | Observed | Ceiling | Headroom | Status |",
    "| --- | ---: | ---: | ---: | --- |",
  ];
  for (const m of metrics) {
    const headroom = m.ceiling - m.observed;
    const headroomText =
      headroom >= 0 ? `+${formatValue(headroom, m.unit)}` : `-${formatValue(-headroom, m.unit)}`;
    const status = m.observed <= m.ceiling ? "PASS" : "FAIL";
    lines.push(
      `| ${m.label} | ${formatValue(m.observed, m.unit)} | ${formatValue(m.ceiling, m.unit)} | ${headroomText} | ${status} |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

const countOpenSockets = (sockets: ReadonlyArray<FakeWebSocket>) =>
  sockets.filter(
    (s) => s.readyState === FakeWebSocket.OPEN || s.readyState === FakeWebSocket.CONNECTING,
  ).length;

const measureTimeUntil = <E>(waiter: Effect.Effect<void, E>, stepMs: number, maxSteps: number) =>
  Effect.gen(function* () {
    const start = yield* Clock.currentTimeMillis;
    const fiber = yield* waiter.pipe(
      Effect.andThen(Clock.currentTimeMillis),
      Effect.forkScoped({ startImmediately: true }),
    );
    for (let i = 0; i < maxSteps && fiber.pollUnsafe() === undefined; i += 1) {
      yield* TestClock.adjust(`${stepMs} millis`);
    }
    if (fiber.pollUnsafe() === undefined) {
      yield* Fiber.interrupt(fiber);
      return yield* Effect.die(
        new Error(`measureTimeUntil exceeded virtual budget of ${stepMs * maxSteps} ms`),
      );
    }
    const doneAt = yield* Fiber.join(fiber);
    return doneAt - start;
  });

const measureThreeTierFailover = Effect.fn("routingBenchmark.threeTierFailover")(function* (
  routeOrder: "responsive" | "saved",
) {
  const lanOrigin = "http://192.168.1.70:3773";
  const tailnetOrigin =
    routeOrder === "saved" ? "https://desktop.example.ts.net" : "http://100.101.102.70:3773";
  const relayOrigin = "https://tunnel-tier3.example.test";
  const box = Story.Host.define("bench-tier3", {
    label: "3-Tier Box",
    httpBaseUrl: lanOrigin,
    aliasOrigins: [tailnetOrigin, relayOrigin],
  });

  let lanToTailnetMs = 0;
  let tailnetToRelayMs = 0;
  let relayToTailnetMs = 0;
  let maxOpenSockets = 0;

  yield* Story.make({
    name: "bench-3-tier-failover",
    connection: { routeOrder },
    initialCloudAccount: { accountId: "account-1" },
    hosts: [box],
  })(
    Story.Relay.linkHost(box, { httpBaseUrl: relayOrigin }),
    Story.Client.registerBearer(box, { httpBaseUrl: lanOrigin, connectionId: "bearer:lan-tier3" }),
    Story.Client.registerBearer(box, {
      httpBaseUrl: tailnetOrigin,
      connectionId: "bearer:tail-tier3",
    }),
    Story.Client.registerRelay(box),
    Story.Client.awaitConnected(box, { minGeneration: 1 }),
    Story.do("leave the LAN, lose the tailnet, then restore the tailnet while on relay", (state) =>
      Effect.gen(function* () {
        const host = state.host(box);
        const measureSwitch = Effect.fnUntraced(function* (generation: number) {
          yield* state.platform.emitWakeup("network-changed");
          const elapsed = yield* measureTimeUntil(
            state
              .awaitState(
                box.environmentId,
                (s) => s.phase === "connected" && s.generation >= generation,
              )
              .pipe(Effect.asVoid),
            100,
            400,
          );
          yield* TestClock.adjust("500 millis");
          maxOpenSockets = Math.max(maxOpenSockets, countOpenSockets(host.sockets));
          return elapsed;
        });
        expect((yield* state.currentPrepared(box.environmentId))?.httpBaseUrl).toContain(lanOrigin);

        // 1. Blackhole LAN (leave home Wi-Fi) + network-changed -> failover to Tailnet.
        host.endpointBehavior(lanOrigin).httpSilent = true;
        host.endpointBehavior(lanOrigin).socketSilent = true;
        lanToTailnetMs = yield* measureSwitch(2);
        expect((yield* state.currentPrepared(box.environmentId))?.httpBaseUrl).toContain(
          tailnetOrigin,
        );

        // 2. Blackhole Tailnet + network-changed -> failover to Relay.
        host.endpointBehavior(tailnetOrigin).httpSilent = true;
        host.endpointBehavior(tailnetOrigin).socketSilent = true;
        tailnetToRelayMs = yield* measureSwitch(3);
        expect((yield* state.currentPrepared(box.environmentId))?.target._tag).toBe(
          "RelayConnectionTarget",
        );

        // Restore the VPN while an earlier relay probe and LAN checks are still pending.
        host.endpointBehavior(relayOrigin).socketSilent = true;
        host.endpointBehavior(relayOrigin).httpSilent = true;
        yield* state.platform.emitWakeup("application-active");
        yield* TestClock.adjust("100 millis");
        host.endpointBehavior(tailnetOrigin).httpSilent = false;
        host.endpointBehavior(tailnetOrigin).socketSilent = false;
        relayToTailnetMs = yield* measureSwitch(4);
        expect((yield* state.currentPrepared(box.environmentId))?.httpBaseUrl).toContain(
          tailnetOrigin,
        );
      }),
    ),
  );

  return { lanToTailnetMs, tailnetToRelayMs, relayToTailnetMs, maxOpenSockets };
});

const measureFlappingLanOver10m = Effect.fn("routingBenchmark.flappingLan")(function* () {
  const lanOrigin = "http://192.168.1.71:3773";
  const relayOrigin = "https://tunnel-flap.example.test";
  const box = Story.Host.define("bench-flap", {
    label: "Flapping LAN Box",
    httpBaseUrl: lanOrigin,
    aliasOrigins: [relayOrigin],
  });

  let lanDropsIn10m = 0;

  yield* Story.make({
    name: "bench-flapping-lan",
    initialCloudAccount: { accountId: "account-1" },
    hosts: [box],
  })(
    Story.Relay.linkHost(box, { httpBaseUrl: relayOrigin }),
    Story.do("start on Relay while LAN is down, then make LAN flap every 500ms for 10m", (state) =>
      Effect.gen(function* () {
        const host = state.host(box);
        host.endpointBehavior(lanOrigin).httpSilent = true;
        host.endpointBehavior(lanOrigin).socketSilent = true;
        yield* Story.Client.registerBearer(box, {
          httpBaseUrl: lanOrigin,
          connectionId: "bearer:lan-flap",
        }).run(state);
        yield* Story.Client.registerRelay(box).run(state);
        yield* TestClock.adjust("600 millis");
        yield* state.awaitState(box.environmentId, (s) => s.phase === "connected");
        expect((yield* state.currentPrepared(box.environmentId))?.target._tag).toBe(
          "RelayConnectionTarget",
        );

        // LAN starts answering HTTP 200 and opening WS, then drops 500ms after connecting.
        host.endpointBehavior(lanOrigin).httpSilent = false;
        host.endpointBehavior(lanOrigin).socketSilent = false;
        yield* state.platform.emitWakeup("network-changed");

        // Simulate 10 minutes in 400ms steps (< ROUTE_CHECK_HEAD_START_MS = 500ms so async LAN
        // descriptor fetches settle before head-start expires): whenever connected on LAN, drop it.
        let relayConnectedSteps = 0;
        for (let step = 0; step < 1_500; step += 1) {
          yield* TestClock.adjust("400 millis");
          const s = yield* state.currentState(box.environmentId);
          const p = yield* state.currentPrepared(box.environmentId);
          if (s?.phase === "connected" && p?.target._tag === "RelayConnectionTarget") {
            relayConnectedSteps += 1;
          }
          if (s?.phase === "connected" && p?.httpBaseUrl.includes(lanOrigin)) {
            const openLan = host.sockets.filter(
              (sock) =>
                sock.origin.replace(/^ws/, "http") === lanOrigin &&
                sock.readyState === FakeWebSocket.OPEN,
            );
            if (openLan.length > 0) {
              host.dropSockets({ origin: lanOrigin, code: 1006, reason: "flaky-lan" });
              lanDropsIn10m += 1;
            }
          }
        }
        // Guard against "fixing" flapping by never attempting LAN or by staying offline:
        // the client must upgrade to LAN at least once, drop it, and then stay stably on Relay.
        expect(lanDropsIn10m).toBeGreaterThanOrEqual(1);
        expect(relayConnectedSteps).toBeGreaterThanOrEqual(1_400);
      }),
    ),
  );

  return lanDropsIn10m;
});

const measureRefusedLanProbesIn30m = Effect.fn("routingBenchmark.refusedLan30m")(function* () {
  const lanOrigin = "http://192.168.1.72:3773";
  const relayOrigin = "https://tunnel-refused.example.test";
  const box = Story.Host.define("bench-refused-30m", {
    label: "Refused LAN Box",
    httpBaseUrl: lanOrigin,
    aliasOrigins: [relayOrigin],
  });

  let refusedLanHttpRequests = 0;

  yield* Story.make({
    name: "bench-refused-lan-30m",
    initialCloudAccount: { accountId: "account-1" },
    hosts: [box],
  })(
    Story.Relay.linkHost(box, { httpBaseUrl: relayOrigin }),
    Story.do(
      "connect on Relay while LAN refuses ws-ticket with 401 and measure probes over 30m",
      (state) =>
        Effect.gen(function* () {
          const host = state.host(box);
          let ticketCount = 0;
          host.setHttpHandler("/api/auth/websocket-ticket/rpc", ({ url }) =>
            url.origin === lanOrigin
              ? Effect.succeed(
                  Response.json(
                    {
                      _tag: "EnvironmentAuthInvalidError",
                      code: "auth_invalid",
                      reason: "invalid_credential",
                      credentialFailureReason: "session_revoked",
                      traceId: "trace-refused-bench",
                    },
                    { status: 401 },
                  ),
                )
              : Effect.succeed(
                  Response.json({
                    ticket: `relay-ticket-${++ticketCount}`,
                    expiresAt: "2099-01-01T00:00:00.000Z",
                  }),
                ),
          );
          yield* Story.Client.registerBearer(box, {
            httpBaseUrl: lanOrigin,
            connectionId: "bearer:lan-refused",
          }).run(state);
          yield* Story.Client.registerRelay(box).run(state);
          yield* TestClock.adjust("600 millis");
          yield* state.awaitState(box.environmentId, (s) => s.phase === "connected");
          expect((yield* state.currentPrepared(box.environmentId))?.target._tag).toBe(
            "RelayConnectionTarget",
          );

          const countLanHttp = () =>
            host.httpRequests.filter((r) => new URL(r.url).origin === lanOrigin).length;
          const before = countLanHttp();
          for (let m = 0; m < 30; m += 1) {
            yield* TestClock.adjust("1 minute");
          }
          refusedLanHttpRequests = countLanHttp() - before;
        }),
    ),
  );

  return refusedLanHttpRequests;
});

const measureSilentDirectProbesIn30m = Effect.fn("routingBenchmark.silentDirect30m")(function* () {
  const lanOrigin = "http://192.168.1.73:3773";
  const tailnetOrigin = "http://100.101.102.73:3773";
  const relayOrigin = "https://tunnel-silent.example.test";
  const box = Story.Host.define("bench-silent-30m", {
    label: "Silent Direct Box",
    httpBaseUrl: lanOrigin,
    aliasOrigins: [tailnetOrigin, relayOrigin],
  });

  let silentDirectProbes = 0;

  yield* Story.make({
    name: "bench-silent-direct-30m",
    initialCloudAccount: { accountId: "account-1" },
    hosts: [box],
  })(
    Story.Relay.linkHost(box, { httpBaseUrl: relayOrigin }),
    Story.do(
      "connect on Relay while LAN + Tailnet are silent and measure probes over 30m",
      (state) =>
        Effect.gen(function* () {
          const host = state.host(box);
          host.endpointBehavior(lanOrigin).httpSilent = true;
          host.endpointBehavior(lanOrigin).socketSilent = true;
          host.endpointBehavior(tailnetOrigin).httpSilent = true;
          host.endpointBehavior(tailnetOrigin).socketSilent = true;

          yield* Story.Client.registerBearer(box, {
            httpBaseUrl: lanOrigin,
            connectionId: "bearer:lan-silent",
          }).run(state);
          yield* Story.Client.registerBearer(box, {
            httpBaseUrl: tailnetOrigin,
            connectionId: "bearer:tail-silent",
          }).run(state);
          yield* Story.Client.registerRelay(box).run(state);
          yield* TestClock.adjust("600 millis");
          yield* state.awaitState(box.environmentId, (s) => s.phase === "connected");
          // Drain initial 2.5s route-check fibers before starting the 30-minute steady-state count.
          yield* TestClock.adjust("3 seconds");

          const countDirectHttp = () =>
            host.httpRequests.filter((r) => {
              const o = new URL(r.url).origin;
              return o === lanOrigin || o === tailnetOrigin;
            }).length;
          const before = countDirectHttp();
          for (let m = 0; m < 30; m += 1) {
            yield* TestClock.adjust("1 minute");
          }
          silentDirectProbes = countDirectHttp() - before;
        }),
    ),
  );

  return silentDirectProbes;
});

const measureRelayRefusedDeadDirectAttempt = Effect.fn("routingBenchmark.relayRefusedDeadDirect")(
  function* () {
    const lanOrigin = "http://192.168.1.74:3773";
    const tailnetOrigin = "http://100.101.102.74:3773";
    const relayOrigin = "https://tunnel-refused-dead.example.test";
    const box = Story.Host.define("bench-relay-refused-dead", {
      label: "Relay Refused Dead Direct",
      httpBaseUrl: lanOrigin,
      aliasOrigins: [tailnetOrigin, relayOrigin],
    });

    let attemptMs = 0;
    let directHttpProbes = 0;

    yield* Story.make({
      name: "bench-relay-refused-dead-direct",
      initialCloudAccount: { accountId: "account-1" },
      hosts: [box],
    })(
      Story.Relay.linkHost(box, { httpBaseUrl: relayOrigin }),
      Story.Auth.setRelay(box, { connectFault: { kind: "tunnel_not_enabled" } }),
      Story.do(
        "measure single attempt duration and probes when LAN+Tailnet silent and Relay refuses",
        (state) =>
          Effect.gen(function* () {
            const host = state.host(box);
            host.endpointBehavior(lanOrigin).httpSilent = true;
            host.endpointBehavior(lanOrigin).socketSilent = true;
            host.endpointBehavior(tailnetOrigin).httpSilent = true;
            host.endpointBehavior(tailnetOrigin).socketSilent = true;

            yield* Story.Client.registerBearer(box, {
              httpBaseUrl: lanOrigin,
              connectionId: "bearer:lan-rr",
            }).run(state);
            yield* Story.Client.registerBearer(box, {
              httpBaseUrl: tailnetOrigin,
              connectionId: "bearer:tail-rr",
            }).run(state);
            yield* Story.Client.registerRelay(box).run(state);

            attemptMs = yield* measureTimeUntil(
              state.awaitState(box.environmentId, (s) => s.phase === "backoff").pipe(Effect.asVoid),
              100,
              250,
            );
            directHttpProbes = host.httpRequests.filter((r) => {
              const o = new URL(r.url).origin;
              return o === lanOrigin || o === tailnetOrigin;
            }).length;
          }),
      ),
    );

    return { attemptMs, directHttpProbes };
  },
);

const measureMobileLongResumeDeadSocket = Effect.fn("routingBenchmark.mobileLongResume")(
  function* () {
    const lanOrigin = "http://192.168.1.75:3773";
    const box = Story.Host.define("bench-mobile-resume", {
      label: "Mobile Resume Box",
      httpBaseUrl: lanOrigin,
    });

    let resumeMs = 0;
    let openSocketsAfter = 0;

    yield* Story.make({ name: "bench-mobile-long-resume", hosts: [box] })(
      Story.Client.registerBearer(box, { httpBaseUrl: lanOrigin }),
      Story.Client.awaitConnected(box, { minGeneration: 1 }),
      Story.do(
        "kill live socket silently, fire application-active-long, measure recovery ms + socket disposal",
        (state) =>
          Effect.gen(function* () {
            const host = state.host(box);
            // Simulate OS killing the suspended socket silently while the host itself is reachable.
            host.setProbeBehavior({ mode: "silent" });
            host.endpointBehavior(lanOrigin).suppressPong = true;
            yield* state.platform.emitWakeup("application-active-long");
            resumeMs = yield* measureTimeUntil(
              state
                .awaitState(box.environmentId, (s) => s.phase === "connected" && s.generation >= 2)
                .pipe(Effect.asVoid),
              50,
              100,
            );
            yield* TestClock.adjust("500 millis");
            openSocketsAfter = countOpenSockets(host.sockets);
          }),
      ),
    );

    return { resumeMs, openSocketsAfter };
  },
);

const measureDisposalHygiene = Effect.fn("routingBenchmark.disposalHygiene")(function* () {
  const lanOrigin = "http://192.168.1.76:3773";
  const relayOrigin = "https://tunnel-dispose.example.test";
  const box = Story.Host.define("bench-dispose", {
    label: "Disposal Hygiene Box",
    httpBaseUrl: lanOrigin,
    aliasOrigins: [relayOrigin],
  });

  let openSocketsAfterDisable = 0;
  let idleRequestsIn5m = 0;

  yield* Story.make({
    name: "bench-disposal-hygiene",
    initialCloudAccount: { accountId: "account-1" },
    hosts: [box],
  })(
    Story.Relay.linkHost(box, { httpBaseUrl: relayOrigin }),
    Story.Client.registerBearer(box, { httpBaseUrl: lanOrigin, connectionId: "bearer:lan-disp" }),
    Story.Client.registerRelay(box),
    Story.Client.awaitConnected(box, { minGeneration: 1 }),
    Story.do(
      "toggle enable/disable 3x, disable permanently, verify 0 sockets and 0 idle requests over 5m",
      (state) =>
        Effect.gen(function* () {
          const host = state.host(box);
          for (let i = 0; i < 3; i += 1) {
            yield* state.registry().setEnabled(box.environmentId, false);
            yield* state.awaitState(box.environmentId, (s) => s.phase === "available");
            yield* state.registry().setEnabled(box.environmentId, true);
            yield* state.awaitState(box.environmentId, (s) => s.phase === "connected");
          }
          yield* state.registry().setEnabled(box.environmentId, false);
          yield* state.awaitState(box.environmentId, (s) => s.phase === "available");
          yield* TestClock.adjust("1 second");

          openSocketsAfterDisable = countOpenSockets(host.sockets);
          const httpBefore = host.httpRequests.length;
          const socketsBefore = host.sockets.length;
          const relayBefore = state.relay.connectCalls.length;
          for (let m = 0; m < 5; m += 1) {
            yield* TestClock.adjust("1 minute");
          }
          idleRequestsIn5m =
            host.httpRequests.length -
            httpBefore +
            (host.sockets.length - socketsBefore) +
            (state.relay.connectCalls.length - relayBefore);
        }),
    ),
  );

  return { openSocketsAfterDisable, idleRequestsIn5m };
});

const measureColdStartRouteMemory = Effect.fn("routingBenchmark.coldStartRouteMemory")(
  function* () {
    const officeWorkLan = "http://192.168.10.50:3773";
    const officeRelayOrigin = "https://tunnel-coldstart-office.example.test";
    const dualWorkLan = "http://192.168.10.51:3773";
    const dualHomeLan = "http://192.168.1.51:3773";
    const dualRelayOrigin = "https://tunnel-coldstart-dual.example.test";
    const officeBox = Story.Host.define("bench-coldstart-office", {
      label: "Office Box",
      httpBaseUrl: officeWorkLan,
      aliasOrigins: [officeRelayOrigin],
    });
    const dualLanBox = Story.Host.define("bench-coldstart-duallan", {
      label: "Dual LAN Box",
      httpBaseUrl: dualWorkLan,
      aliasOrigins: [dualHomeLan, dualRelayOrigin],
    });

    let rememberedReloadMs = 0;
    let dualLanColdStartMs = 0;

    yield* Story.make({
      name: "bench-cold-start-route-memory",
      initialCloudAccount: { accountId: "account-1" },
      hosts: [officeBox, dualLanBox],
    })(
      Story.Relay.linkHost(officeBox, { httpBaseUrl: officeRelayOrigin }),
      Story.Relay.linkHost(dualLanBox, { httpBaseUrl: dualRelayOrigin }),
      Story.do("connect at home over Relay, reload app, and verify 0ms cold-start skip", (state) =>
        Effect.gen(function* () {
          const officeHost = state.host(officeBox);
          officeHost.endpointBehavior(officeWorkLan).httpSilent = true;
          officeHost.endpointBehavior(officeWorkLan).socketSilent = true;

          // First session at home: pays the 500ms work-LAN head start once, lands on Relay.
          yield* Story.Client.registerBearer(officeBox, {
            httpBaseUrl: officeWorkLan,
            connectionId: "bearer:work-lan",
          }).run(state);
          yield* Story.Client.registerRelay(officeBox).run(state);
          yield* TestClock.adjust("600 millis");
          yield* state.awaitState(officeBox.environmentId, (s) => s.phase === "connected");
          expect((yield* state.currentPrepared(officeBox.environmentId))?.target._tag).toBe(
            "RelayConnectionTarget",
          );
          yield* state.storage.awaitLastConnectedRoute(officeBox.environmentId, "relay");

          // Simulate reopening the phone app at home: must skip the 500ms dead work-LAN wait.
          yield* state.restart();
          rememberedReloadMs = yield* measureTimeUntil(
            state
              .awaitState(officeBox.environmentId, (s) => s.phase === "connected")
              .pipe(Effect.asVoid),
            25,
            80,
          );
          expect((yield* state.currentPrepared(officeBox.environmentId))?.target._tag).toBe(
            "RelayConnectionTarget",
          );

          // Arrive back at the office: background check after cold-start upgrades back to work-LAN
          // and remembers it for subsequent office opens.
          officeHost.endpointBehavior(officeWorkLan).httpSilent = false;
          officeHost.endpointBehavior(officeWorkLan).socketSilent = false;
          yield* state.restart();
          yield* state.awaitState(officeBox.environmentId, (s) => s.phase === "connected");
          yield* TestClock.adjust("200 millis");
          yield* state.awaitState(
            officeBox.environmentId,
            (s) => s.phase === "connected" && s.generation >= 2,
          );
          expect((yield* state.currentPrepared(officeBox.environmentId))?.httpBaseUrl).toContain(
            officeWorkLan,
          );
          yield* state.storage.awaitLastConnectedRoute(officeBox.environmentId, "bearer:work-lan");
        }),
      ),
      Story.do(
        "cold-start dual-LAN box ([work-LAN silent, home-LAN fast]) races same tier in <100ms",
        (state) =>
          Effect.gen(function* () {
            const dualHost = state.host(dualLanBox);
            dualHost.endpointBehavior(dualWorkLan).httpSilent = true;
            dualHost.endpointBehavior(dualWorkLan).socketSilent = true;

            // Register home LAN before work LAN: upsertRoute inserts newer same-kind routes ahead
            // of earlier ones, placing the silent work LAN at index 0 ahead of the fast home LAN.
            yield* Story.Client.registerBearer(dualLanBox, {
              httpBaseUrl: dualHomeLan,
              connectionId: "bearer:dual-home-lan",
            }).run(state);
            yield* Story.Client.registerBearer(dualLanBox, {
              httpBaseUrl: dualWorkLan,
              connectionId: "bearer:dual-work-lan",
            }).run(state);
            yield* Story.Client.registerRelay(dualLanBox).run(state);
            expect(state.storage.targetsByEnv.get(dualLanBox.environmentId)?.[0]).toMatchObject({
              _tag: "BearerConnectionTarget",
              connectionId: "bearer:dual-work-lan",
            });
            // Clear any remembered route so this measures a true first-time dual-LAN cold start.
            state.storage.lastConnectedRoutes.delete(dualLanBox.environmentId);
            yield* state.restart();

            dualLanColdStartMs = yield* measureTimeUntil(
              state
                .awaitState(dualLanBox.environmentId, (s) => s.phase === "connected")
                .pipe(Effect.asVoid),
              25,
              80,
            );
            expect((yield* state.currentPrepared(dualLanBox.environmentId))?.httpBaseUrl).toContain(
              dualHomeLan,
            );
          }),
      ),
    );

    return { rememberedReloadMs, dualLanColdStartMs };
  },
);

const measureReconnectPastSilentLan = Effect.fn("routingBenchmark.reconnectPastSilentLan")(
  function* () {
    const lanOrigin = "http://192.168.1.60:3773";
    const tailnetOrigin = "http://100.101.102.60:3773";
    const box = Story.Host.define("bench-silent-lan", {
      label: "Firewalled Box",
      httpBaseUrl: lanOrigin,
      aliasOrigins: [tailnetOrigin],
    });

    let silentLanMs = 0;

    yield* Story.make({ name: "bench-reconnect-past-silent-lan", hosts: [box] })(
      Story.Client.registerBearer(box, {
        httpBaseUrl: lanOrigin,
        connectionId: "bearer:lan-60",
      }),
      Story.Client.registerBearer(box, {
        httpBaseUrl: tailnetOrigin,
        connectionId: "bearer:tailnet-60",
      }),
      Story.Client.awaitConnected(box, { minGeneration: 1 }),
      Story.do("keep a LAN just behind the tailnet, then reconnect once it is silent", (state) =>
        Effect.gen(function* () {
          const host = state.host(box);
          const lan = host.endpointBehavior(lanOrigin);
          const reconnect = Effect.fnUntraced(function* (generation: number) {
            // An older session is stable, so losing it does not cool its route down.
            yield* TestClock.adjust("31 seconds");
            for (const socket of host.sockets) {
              if (socket.readyState === FakeWebSocket.OPEN) socket.close(1012);
            }
            yield* state.platform.emitWakeup("application-active-long");
            return yield* measureTimeUntil(
              state
                .awaitState(
                  box.environmentId,
                  (s) => s.phase === "connected" && s.generation >= generation,
                )
                .pipe(Effect.asVoid),
              10,
              200,
            );
          });
          host.endpointBehavior(tailnetOrigin).httpDelay = "100 millis";
          lan.httpDelay = "160 millis";
          yield* reconnect(2);
          expect((yield* state.currentPrepared(box.environmentId))?.httpBaseUrl).toContain(
            lanOrigin,
          );

          lan.httpSilent = true;
          silentLanMs = yield* reconnect(3);
          expect((yield* state.currentPrepared(box.environmentId))?.httpBaseUrl).toContain(
            tailnetOrigin,
          );
        }),
      ),
    );

    return silentLanMs;
  },
);

describe("client multi-route failover, anti-flapping & connection hygiene benchmark", () => {
  it.effect("measures routing failover, anti-flapping, resume, and disposal ceilings", () =>
    Effect.gen(function* () {
      const tier3 = yield* measureThreeTierFailover("responsive");
      const saved = yield* measureThreeTierFailover("saved");
      const flappingDrops = yield* measureFlappingLanOver10m();
      const refusedLanHttp = yield* measureRefusedLanProbesIn30m();
      const silentDirectProbes = yield* measureSilentDirectProbesIn30m();
      const relayRefused = yield* measureRelayRefusedDeadDirectAttempt();
      const mobileResume = yield* measureMobileLongResumeDeadSocket();
      const coldStart = yield* measureColdStartRouteMemory();
      const silentLanMs = yield* measureReconnectPastSilentLan();
      const disposal = yield* measureDisposalHygiene();

      const metrics: ReadonlyArray<RoutingBenchmarkMetric> = [
        {
          id: "failover-lan-to-tailnet-ms",
          label: "LAN -> Tailnet failover time on blackhole + network-changed",
          unit: "ms",
          observed: tier3.lanToTailnetMs,
          ceiling: ROUTING_CEILINGS["failover-lan-to-tailnet-ms"],
        },
        {
          id: "failover-lan-to-tailnet-saved-ms",
          label: "LAN -> Tailnet failover time in saved order",
          unit: "ms",
          observed: saved.lanToTailnetMs,
          ceiling: ROUTING_CEILINGS["failover-lan-to-tailnet-saved-ms"],
        },
        {
          id: "failover-tailnet-to-relay-ms",
          label: "Tailnet -> Relay failover time on blackhole + network-changed",
          unit: "ms",
          observed: tier3.tailnetToRelayMs,
          ceiling: ROUTING_CEILINGS["failover-tailnet-to-relay-ms"],
        },
        {
          id: "failover-tailnet-to-relay-saved-ms",
          label: "Tailnet -> Relay failover time in saved order",
          unit: "ms",
          observed: saved.tailnetToRelayMs,
          ceiling: ROUTING_CEILINGS["failover-tailnet-to-relay-saved-ms"],
        },
        {
          id: "recover-relay-to-tailnet-ms",
          label: "Return to Tailnet during an unanswered relay probe",
          unit: "ms",
          observed: Math.max(tier3.relayToTailnetMs, saved.relayToTailnetMs),
          ceiling: ROUTING_CEILINGS["recover-relay-to-tailnet-ms"],
        },
        {
          id: "failover-open-sockets",
          label: "Max open sockets after 3-tier failover",
          unit: "count",
          observed: Math.max(tier3.maxOpenSockets, saved.maxOpenSockets),
          ceiling: ROUTING_CEILINGS["failover-open-sockets"],
        },
        {
          id: "flapping-lan-drops-in-10m",
          label: "Flapping LAN connect/drop cycles over 10m (with healthy Relay)",
          unit: "count",
          observed: flappingDrops,
          ceiling: ROUTING_CEILINGS["flapping-lan-drops-in-10m"],
        },
        {
          id: "refused-lan-http-requests-in-30m",
          label: "HTTP requests sent to 401-refused LAN over 30m Relay session",
          unit: "count",
          observed: refusedLanHttp,
          ceiling: ROUTING_CEILINGS["refused-lan-http-requests-in-30m"],
        },
        {
          id: "silent-lan-tailnet-http-probes-in-30m",
          label: "HTTP probes sent to silent LAN + Tailnet over 30m Relay session",
          unit: "count",
          observed: silentDirectProbes,
          ceiling: ROUTING_CEILINGS["silent-lan-tailnet-http-probes-in-30m"],
        },
        {
          id: "relay-refused-dead-direct-attempt-ms",
          label: "Outage attempt duration (silent LAN+Tailnet, Relay refused)",
          unit: "ms",
          observed: relayRefused.attemptMs,
          ceiling: ROUTING_CEILINGS["relay-refused-dead-direct-attempt-ms"],
        },
        {
          id: "relay-refused-dead-direct-http-probes",
          label: "Direct HTTP probes per attempt (silent LAN+Tailnet, Relay refused)",
          unit: "count",
          observed: relayRefused.directHttpProbes,
          ceiling: ROUTING_CEILINGS["relay-refused-dead-direct-http-probes"],
        },
        {
          id: "mobile-long-resume-dead-socket-ms",
          label: "Mobile long-resume recovery time against silently dead socket",
          unit: "ms",
          observed: mobileResume.resumeMs,
          ceiling: ROUTING_CEILINGS["mobile-long-resume-dead-socket-ms"],
        },
        {
          id: "mobile-long-resume-open-sockets",
          label: "Open sockets remaining after mobile long-resume replacement",
          unit: "count",
          observed: mobileResume.openSocketsAfter,
          ceiling: ROUTING_CEILINGS["mobile-long-resume-open-sockets"],
        },
        {
          id: "cold-start-remembered-route-ms",
          label: "Cold-start connect latency at home with remembered Relay (dead work LAN)",
          unit: "ms",
          observed: coldStart.rememberedReloadMs,
          ceiling: ROUTING_CEILINGS["cold-start-remembered-route-ms"],
        },
        {
          id: "cold-start-dual-lan-same-tier-ms",
          label: "First cold-start connect latency with [silent work LAN, fast home LAN]",
          unit: "ms",
          observed: coldStart.dualLanColdStartMs,
          ceiling: ROUTING_CEILINGS["cold-start-dual-lan-same-tier-ms"],
        },
        {
          id: "reconnect-silent-lan-answering-tailnet-ms",
          label: "Reconnect latency with [silent LAN, tailnet answering in 100 ms]",
          unit: "ms",
          observed: silentLanMs,
          ceiling: ROUTING_CEILINGS["reconnect-silent-lan-answering-tailnet-ms"],
        },
        {
          id: "disposal-open-sockets-after-disable",
          label: "Open sockets remaining after 3x toggle + disable",
          unit: "count",
          observed: disposal.openSocketsAfterDisable,
          ceiling: ROUTING_CEILINGS["disposal-open-sockets-after-disable"],
        },
        {
          id: "disposal-idle-requests-in-5m",
          label: "HTTP/WS/Relay requests sent over 5m while disabled",
          unit: "count",
          observed: disposal.idleRequestsIn5m,
          ceiling: ROUTING_CEILINGS["disposal-idle-requests-in-5m"],
        },
      ];

      process.stdout.write(`${renderMarkdownReport(metrics)}\n`);

      const violations = metrics
        .filter((m) => m.observed > m.ceiling)
        .map(
          (m) =>
            `${m.id}: observed ${formatValue(m.observed, m.unit)} > ceiling ${formatValue(m.ceiling, m.unit)}`,
        );
      expect(violations).toEqual([]);
    }),
  );
});
