import { ClientActivityReportInput, EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
} from "../src/connection/catalog.ts";
import { BearerConnectionTarget } from "../src/connection/model.ts";
import * as EnvironmentRegistry from "../src/connection/registry.ts";
import { makeBackgroundActivity } from "../src/rpc/backgroundActivity.ts";
import type { FakeWebSocket } from "../testkit/FakeHost.ts";
import * as Story from "../testkit/story/Story.ts";

const decodeActivityReport = Schema.decodeUnknownSync(
  Schema.toCodecJson(ClientActivityReportInput),
);

const authErrorExit = (message: string) => [
  {
    _tag: "Fail" as const,
    error: {
      _tag: "EnvironmentAuthorizationError" as const,
      message,
      requiredScope: "orchestration:read" as const,
    },
  },
];

const awaitSocketRequest = Effect.fn("BackgroundActivityStory.awaitSocketRequest")(function* (
  socket: FakeWebSocket,
  index: number,
) {
  for (;;) {
    const req = socket.sentRequests()[index];
    if (req !== undefined) return req;
    yield* Queue.take(socket.sentChanges);
  }
});

const registerBearer = (state: Story.ClientStoryState, ref: Story.HostRef, token: string) => {
  const connectionId = `bearer:${ref.environmentId}`;
  const httpBaseUrl = ref.options.httpBaseUrl;
  const label = ref.options.label ?? ref.environmentId;
  return state.registry().register(
    new BearerConnectionRegistration({
      target: new BearerConnectionTarget({
        environmentId: ref.environmentId,
        label,
        connectionId,
      }),
      profile: new BearerConnectionProfile({
        connectionId,
        environmentId: ref.environmentId,
        label,
        httpBaseUrl,
        wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
      }),
      credential: new BearerConnectionCredential({ token }),
    }),
  );
};

const mountActivityReporter = Effect.fn("BackgroundActivityStory.mountActivityReporter")(function* (
  state: Story.ClientStoryState,
  clientId: Effect.Effect<string>,
) {
  const activity = makeBackgroundActivity({
    clientKind: "mobile",
    clientId,
    appState: state.platform.appState,
  });
  const reporterScope = yield* Scope.make();
  yield* Layer.buildWithScope(
    activity.layerReporter.pipe(
      Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, state.registry())),
    ),
    reporterScope,
  );
  return { activity, close: Scope.close(reporterScope, Exit.void) };
});

const dropAndReconnect = Effect.fn("BackgroundActivityStory.dropAndReconnect")(function* (
  state: Story.ClientStoryState,
  ref: Story.HostRef,
  minGeneration: number,
  whileDisconnected?: Effect.Effect<void>,
) {
  const host = state.host(ref);
  host.endpointBehavior(host.httpBaseUrl).failSocketOpen = true;
  host.dropSockets();
  yield* state.awaitState(ref.environmentId, (s) => s.phase === "backoff", "backoff");
  if (whileDisconnected !== undefined) yield* whileDisconnected;
  host.endpointBehavior(host.httpBaseUrl).failSocketOpen = false;
  yield* state.registry().retryNow(ref.environmentId);
  yield* state.awaitState(
    ref.environmentId,
    (s) => s.phase === "connected" && s.generation >= minGeneration,
    `reconnected gen ${minGeneration}`,
  );
});

describe("Spec: Background Activity Reporting, Cadence, and Reconnect Races", () => {
  it.effect(
    "drives mobile background activity over real EnvironmentRegistry and RpcSession: VCS scopes, lazy clientId, cadence, zero-timer backgrounding, and reconnect re-report",
    () => {
      const hostA = Story.Host.define(EnvironmentId.make("activity-env-a"), {
        label: "Activity A",
        httpBaseUrl: "https://activity-a.example.test",
      });
      const hostB = Story.Host.define(EnvironmentId.make("activity-env-b"), {
        label: "Activity B",
        httpBaseUrl: "https://activity-b.example.test",
      });
      const story = Story.make({ name: "background-activity-real-runtime", hosts: [hostA, hostB] });

      return story(
        Story.do(
          "verifies VCS scope ref-counting, lazy clientId, 75s cadence, zero-timer backgrounding, and reconnect re-report",
          (state) =>
            Effect.gen(function* () {
              let clientIdCalls = 0;
              const { activity, close } = yield* mountActivityReporter(
                state,
                Effect.sync(() => {
                  clientIdCalls += 1;
                  return `mobile-device-${clientIdCalls}`;
                }),
              );

              // 1. Scope ref-counting, delimiter safety, and throwing listener resilience.
              const env1 = EnvironmentId.make("a");
              const env2 = EnvironmentId.make("a:vcs-status:b");
              const releasePassive = yield* activity.observeSubscription({
                environmentId: env1,
                method: WS_METHODS.subscribeVcsStatus,
                input: { cwd: "/ws", includeRemote: false },
              });
              expect(activity.retainedScopes(env1)).toEqual([]);
              const removeThrower = activity.onRetainedScopesChange(() => {
                throw new Error("listener failed");
              });
              const r1 = yield* activity.observeSubscription({
                environmentId: env1,
                method: WS_METHODS.subscribeVcsStatus,
                input: { cwd: "b:vcs-status:c" },
              });
              const r2 = yield* activity.observeSubscription({
                environmentId: env2,
                method: WS_METHODS.subscribeVcsStatus,
                input: { cwd: "c" },
              });
              expect(activity.retainedScopes(env1)).toEqual([
                { type: "vcs-status", cwd: "b:vcs-status:c" },
              ]);
              expect(activity.retainedScopes(env2)).toEqual([{ type: "vcs-status", cwd: "c" }]);
              yield* releasePassive;
              expect(activity.retainedScopes(env1)).toHaveLength(1);
              yield* Effect.all([r1, r2]);
              expect(activity.retainedScopes(env1)).toEqual([]);
              expect(activity.retainedScopes(env2)).toEqual([]);
              removeThrower();

              // 2. Lazy clientId: 0 calls with no envs or disabled-only env; cached at 1 once connected.
              yield* TestClock.adjust("1 second");
              expect(clientIdCalls).toBe(0);
              yield* registerBearer(state, hostB, "tok-b");
              yield* state.registry().setEnabled(hostB.environmentId, false);
              yield* TestClock.adjust("1 second");
              expect(clientIdCalls).toBe(0);
              expect(state.host(hostB).activityReports).toHaveLength(0);

              yield* registerBearer(state, hostA, "tok-a");
              yield* state.awaitState(
                hostA.environmentId,
                (s) => s.phase === "connected" && s.generation >= 1,
                "hostA connected",
              );
              yield* TestClock.adjust("1 second");
              expect(clientIdCalls).toBe(1);
              const hA = state.host(hostA);
              const hB = state.host(hostB);
              expect(hA.activityReports).toHaveLength(1);
              expect(hA.activityReports[0]).toMatchObject({
                environmentId: hostA.environmentId,
                clientId: "mobile-device-1",
                visible: true,
                ttlMs: 120_000,
              });

              yield* state.registry().setEnabled(hostB.environmentId, true);
              yield* state.awaitState(
                hostB.environmentId,
                (s) => s.phase === "connected" && s.generation >= 1,
                "hostB connected",
              );
              yield* TestClock.adjust("1 second");
              expect(clientIdCalls).toBe(1);
              expect(hB.activityReports).toHaveLength(1);

              // 3. Per-env VCS scope edit reports only to hostA (skips unchanged hostB).
              const aBeforeScope = hA.activityReports.length;
              const bBeforeScope = hB.activityReports.length;
              const relScopeA = yield* activity.observeSubscription({
                environmentId: hostA.environmentId,
                method: WS_METHODS.subscribeVcsStatus,
                input: { cwd: "/repo-a" },
              });
              yield* TestClock.adjust("1 second");
              expect(hA.activityReports.length).toBe(aBeforeScope + 1);
              expect(hA.activityReports.at(-1)?.scopes).toEqual([
                { type: "provider-status" },
                { type: "vcs-status", cwd: "/repo-a" },
              ]);
              expect(hB.activityReports.length).toBe(bBeforeScope);
              yield* relScopeA;
              yield* TestClock.adjust("1 second");

              // 4. Steady-state 75s cadence stays under 120s TTL (4 reports in 300s).
              const bStart = hB.activityReports.length;
              yield* TestClock.adjust("300 seconds");
              const bSteady = hB.activityReports.slice(bStart);
              expect(bSteady).toHaveLength(4);
              for (let i = 1; i < bSteady.length; i++) {
                const gap =
                  DateTime.toEpochMillis(bSteady[i]!.observedAt) -
                  DateTime.toEpochMillis(bSteady[i - 1]!.observedAt);
                expect(gap).toBeLessThan(bSteady[i - 1]!.ttlMs!);
              }

              // 5. inactive reports on 75s cadence; inactive -> active is no-op; background sends with 0 timer.
              state.platform.appState.set("inactive");
              yield* TestClock.adjust("75 seconds");
              expect(hA.activityReports.at(-1)).toMatchObject({
                appState: "inactive",
                visible: true,
                focused: true,
                recentlyInteracted: true,
              });
              const aBeforeActive = hA.activityReports.length;
              state.platform.appState.set("active");
              yield* TestClock.adjust("1 second");
              expect(hA.activityReports.length).toBe(aBeforeActive);

              const bgSent = yield* Queue.unbounded<ClientActivityReportInput>();
              hA.setRpcHandler(WS_METHODS.serverReportClientActivity, ({ socket, request }) =>
                Effect.gen(function* () {
                  const decoded = decodeActivityReport(request.payload);
                  hA.activityReports.push(decoded);
                  yield* Queue.offer(bgSent, decoded);
                  socket.sendExitSuccess(request.id, null);
                }),
              );
              state.platform.appState.set("background");
              expect(yield* Queue.take(bgSent)).toMatchObject({
                appState: "background",
                visible: false,
                focused: false,
              });
              hA.setRpcHandler(WS_METHODS.serverReportClientActivity, undefined);

              const aWhileBg = hA.activityReports.length;
              yield* TestClock.adjust("150 seconds");
              expect(hA.activityReports.length).toBe(aWhileBg);
              state.platform.appState.set("unknown");
              yield* TestClock.adjust("90 seconds");
              expect(hA.activityReports.length).toBe(aWhileBg);

              // 6. Reconnect re-reports immediately inside the 15s unchanged-skip window.
              state.platform.appState.set("active");
              yield* TestClock.adjust("1 second");
              const aBeforeDrop = hA.activityReports.length;
              yield* dropAndReconnect(
                state,
                hostA,
                2,
                Effect.gen(function* () {
                  state.platform.appState.set("background");
                  yield* TestClock.adjust("1 second");
                  state.platform.appState.set("active");
                  yield* TestClock.adjust("2 seconds");
                  expect(hA.activityReports.length).toBe(aBeforeDrop);
                }),
              );
              yield* TestClock.adjust("1 second");
              expect(hA.activityReports.length).toBeGreaterThan(aBeforeDrop);
              yield* close;
            }),
        ),
      );
    },
  );

  it.effect(
    "handles slow background RPC races, late-ack re-assertion, bounded +2s renewal retry, and clean shutdown over real RpcSession",
    () => {
      const hostA = Story.Host.define(EnvironmentId.make("race-env-a"), {
        label: "Race A",
        httpBaseUrl: "https://race-a.example.test",
      });
      const hostB = Story.Host.define(EnvironmentId.make("race-env-b"), {
        label: "Race B",
        httpBaseUrl: "https://race-b.example.test",
      });
      const story = Story.make({
        name: "background-activity-races-and-retries",
        hosts: [hostA, hostB],
      });

      return story(
        Story.Client.registerBearer(hostA, { bearerToken: "tok-race-a" }),
        Story.Client.registerBearer(hostB, { bearerToken: "tok-race-b" }),
        Story.Client.awaitConnected(hostA, { minGeneration: 1 }),
        Story.Client.awaitConnected(hostB, { minGeneration: 1 }),
        Story.do(
          "verifies quick resume over slow background RPC, slow-link single re-assert, reconnect-while-bg races, bounded +2s retry, and shutdown",
          (state) =>
            Effect.gen(function* () {
              const hA = state.host(hostA);
              const hB = state.host(hostB);
              type ActivityMode =
                | "normal"
                | "delay-bg-2s"
                | "slow-500ms"
                | "fail-once"
                | "fail-always"
                | "hang-once";
              let modeA: ActivityMode = "delay-bg-2s";
              const delivered: Array<{
                readonly envId: EnvironmentId;
                readonly visible: boolean;
                readonly atMs: number;
              }> = [];
              const recordDelivery = (envId: EnvironmentId, visible: boolean) =>
                Clock.currentTimeMillis.pipe(
                  Effect.map((atMs) => {
                    delivered.push({ envId, visible, atMs });
                  }),
                );

              const wireHandler =
                (envId: EnvironmentId, isA: boolean) =>
                ({
                  socket,
                  request,
                }: {
                  readonly socket: FakeWebSocket;
                  readonly request: { readonly id: string | number; readonly payload: unknown };
                }) =>
                  Effect.gen(function* () {
                    const { visible } = decodeActivityReport(request.payload);
                    if (isA) {
                      if (modeA === "delay-bg-2s" && !visible) yield* Effect.sleep("2 seconds");
                      else if (modeA === "slow-500ms") yield* Effect.sleep("500 millis");
                      else if (modeA === "fail-once" || modeA === "fail-always") {
                        const message = modeA === "fail-once" ? "transient" : "offline";
                        if (modeA === "fail-once") modeA = "normal";
                        yield* recordDelivery(envId, visible);
                        socket.sendExitFailure(request.id, authErrorExit(message));
                        return;
                      } else if (modeA === "hang-once") {
                        modeA = "normal";
                        yield* recordDelivery(envId, visible);
                        return yield* Effect.never;
                      }
                    }
                    yield* recordDelivery(envId, visible);
                    socket.sendExitSuccess(request.id, null);
                  });

              hA.setRpcHandler(
                WS_METHODS.serverReportClientActivity,
                wireHandler(hostA.environmentId, true),
              );
              hB.setRpcHandler(
                WS_METHODS.serverReportClientActivity,
                wireHandler(hostB.environmentId, false),
              );

              const { activity, close } = yield* mountActivityReporter(
                state,
                Effect.succeed("mobile-race"),
              );
              yield* TestClock.adjust("1 second");
              const aEvents = () => delivered.filter((d) => d.envId === hostA.environmentId);
              const bEvents = () => delivered.filter((d) => d.envId === hostB.environmentId);
              const aVisibleSince = (start: number) =>
                aEvents()
                  .slice(start)
                  .map((d) => d.visible);
              expect(aVisibleSince(0)).toEqual([true]);

              // 1. Slow 2s background RPC on hostA while quickly resuming foreground re-asserts once for hostA only.
              state.platform.appState.set("background");
              yield* Effect.yieldNow;
              yield* TestClock.adjust("500 millis");
              state.platform.appState.set("active");
              yield* Effect.yieldNow;
              yield* TestClock.adjust("500 millis");
              expect(aVisibleSince(0)).toEqual([true, true]);

              yield* TestClock.adjust("1000 millis");
              yield* Effect.yieldNow;
              yield* TestClock.adjust("500 millis");
              expect(aVisibleSince(0)).toEqual([true, true, false, true]);
              expect(bEvents().map((d) => d.visible)).toEqual([true, false, true]);

              // Scope edit on hostB skips hostA (proves late bg ack didn't clobber hostA).
              const aCountBeforeBEdit = aEvents().length;
              const relB = yield* activity.observeSubscription({
                environmentId: hostB.environmentId,
                method: WS_METHODS.subscribeVcsStatus,
                input: { cwd: "/ws-b" },
              });
              yield* TestClock.adjust("1 second");
              expect(aEvents()).toHaveLength(aCountBeforeBEdit);
              yield* relB;

              // 2. Slow-link (500ms): rapid background -> active re-asserts once without ping-pong.
              modeA = "slow-500ms";
              const aBeforeSlow = aEvents().length;
              state.platform.appState.set("background");
              yield* TestClock.adjust("100 millis");
              state.platform.appState.set("active");
              yield* TestClock.adjust("10 seconds");
              expect(aVisibleSince(aBeforeSlow)).toEqual([false, true, true]);

              // 3. Stalled reconnect-while-backgrounded RPC does not block foreground resume or oscillation.
              modeA = "normal";
              state.platform.appState.set("background");
              yield* Effect.yieldNow;
              yield* TestClock.adjust("500 millis");
              yield* dropAndReconnect(
                state,
                hostA,
                2,
                Effect.sync(() => {
                  modeA = "hang-once";
                }),
              );
              const reconnectBgReq = yield* awaitSocketRequest(hA.sockets.at(-1)!, 1);
              expect(reconnectBgReq.tag).toBe(WS_METHODS.serverReportClientActivity);
              yield* Effect.yieldNow;
              expect(modeA).toBe("normal");
              const beforeResume = aEvents().length;
              state.platform.appState.set("active");
              yield* Effect.yieldNow;
              yield* TestClock.adjust("500 millis");
              expect(aVisibleSince(beforeResume)).toEqual([true]);
              state.platform.appState.set("background");
              yield* Effect.yieldNow;
              yield* TestClock.adjust("100 millis");
              expect(aVisibleSince(beforeResume)).toEqual([true, false]);
              // Resume foreground and let the stalled reconnect RPC time out (15s), triggering a single re-assertion.
              state.platform.appState.set("active");
              yield* Effect.yieldNow;
              yield* TestClock.adjust("500 millis");
              expect(aVisibleSince(beforeResume)).toEqual([true, false, true]);
              yield* TestClock.adjust("15 seconds");
              yield* TestClock.adjust("500 millis");
              expect(aVisibleSince(beforeResume)).toEqual([true, false, true, true]);

              // 4. Bounded +2s retry on failed renewal, capped at 1 retry, cancelled on background, 15s timeout fits TTL.
              modeA = "normal";
              yield* TestClock.adjust("1 second");
              const relRetry = yield* activity.observeSubscription({
                environmentId: hostA.environmentId,
                method: WS_METHODS.subscribeVcsStatus,
                input: { cwd: "/ws-retry" },
              });
              yield* TestClock.adjust("1 second");
              const lastGoodAt = aEvents().at(-1)!.atMs;
              const beforeRetryLen = aEvents().length;

              modeA = "fail-once";
              yield* TestClock.adjust("80 seconds");
              const retrySlice = aEvents().slice(beforeRetryLen);
              expect(retrySlice).toHaveLength(2);
              expect(retrySlice[1]!.atMs - retrySlice[0]!.atMs).toBe(2_000);
              expect(retrySlice[1]!.atMs - lastGoodAt).toBeLessThan(120_000);

              const beforeFailAlways = aEvents().length;
              modeA = "fail-always";
              yield* TestClock.adjust("74 seconds");
              expect(aEvents().slice(beforeFailAlways)).toHaveLength(2);

              const beforeCancel = aEvents().length;
              modeA = "fail-once";
              for (let s = 0; s < 80; s++) {
                yield* TestClock.adjust("1 second");
                if (aEvents().length > beforeCancel) break;
              }
              expect(aEvents().length).toBe(beforeCancel + 1);
              state.platform.appState.set("background");
              yield* TestClock.adjust("5 seconds");
              expect(aVisibleSince(beforeCancel)).toEqual([true, false]);

              modeA = "normal";
              state.platform.appState.set("active");
              yield* TestClock.adjust("1 second");
              const goodBeforeHang = aEvents().at(-1)!.atMs;
              const beforeHang = aEvents().length;
              modeA = "hang-once";
              yield* TestClock.adjust("95 seconds");
              const hangSlice = aEvents().slice(beforeHang);
              expect(hangSlice).toHaveLength(2);
              expect(hangSlice[1]!.atMs - hangSlice[0]!.atMs).toBe(17_000);
              expect(hangSlice[1]!.atMs - goodBeforeHang).toBeLessThan(120_000);

              // 5. Clean shutdown emits zero further reports over 300s.
              yield* relRetry;
              const totalBeforeClose = delivered.length;
              yield* close;
              yield* TestClock.adjust("300 seconds");
              expect(delivered).toHaveLength(totalBeforeClose);
            }),
        ),
      );
    },
  );
});
