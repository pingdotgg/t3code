import { type ClientActivityReportInput, EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import { ROUTINE_ATTRIBUTE } from "@t3tools/shared/routineSpan";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import { vi } from "vite-plus/test";

import { AVAILABLE_CONNECTION_STATE, type SupervisorConnectionState } from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";

const reports = vi.hoisted((): Array<ClientActivityReportInput> => []);

vi.mock("./client.ts", async (importOriginal) => {
  const { void: sent } = await import("effect/Effect");
  return {
    ...(await importOriginal<typeof import("./client.ts")>()),
    request: (_method: string, input: ClientActivityReportInput) => {
      reports.push(input);
      return sent;
    },
  };
});

import { makeBackgroundActivity } from "./backgroundActivity.ts";

function makeAppState() {
  const state: { current: string; listener: ((next: string) => void) | undefined } = {
    current: "active",
    listener: undefined,
  };
  return {
    source: {
      current: () => state.current,
      onChange: (listener: (next: string) => void) => {
        state.listener = listener;
        return () => {
          state.listener = undefined;
        };
      },
    },
    change: (next: string) => {
      state.current = next;
      state.listener?.(next);
    },
  };
}

const makeActivity = (appState = makeAppState()) =>
  makeBackgroundActivity({
    clientKind: "mobile",
    clientId: Effect.succeed("mobile-device"),
    appState: appState.source,
  });

describe("mobile background activity", () => {
  it.effect("retains VCS demand only while the mobile subscription is active", () =>
    Effect.gen(function* () {
      const activity = makeActivity();
      const environmentId = EnvironmentId.make("mobile-environment");
      const releasePassive = yield* activity.observeSubscription({
        environmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: "/workspace", includeRemote: false },
      });
      expect(activity.retainedScopes(environmentId)).toEqual([]);
      const release = yield* activity.observeSubscription({
        environmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: "/workspace" },
      });

      expect(activity.retainedScopes(environmentId)).toEqual([
        { type: "vcs-status", cwd: "/workspace" },
      ]);

      yield* releasePassive;
      expect(activity.retainedScopes(environmentId)).toEqual([
        { type: "vcs-status", cwd: "/workspace" },
      ]);

      yield* release;
      expect(activity.retainedScopes(environmentId)).toEqual([]);
    }),
  );

  it.effect("keeps delimiter-containing environment and scope values distinct", () =>
    Effect.gen(function* () {
      const activity = makeActivity();
      const firstEnvironmentId = EnvironmentId.make("a");
      const secondEnvironmentId = EnvironmentId.make("a:vcs-status:b");
      const releaseFirst = yield* activity.observeSubscription({
        environmentId: firstEnvironmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: "b:vcs-status:c" },
      });
      const releaseSecond = yield* activity.observeSubscription({
        environmentId: secondEnvironmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: "c" },
      });

      expect(activity.retainedScopes(firstEnvironmentId)).toEqual([
        { type: "vcs-status", cwd: "b:vcs-status:c" },
      ]);
      expect(activity.retainedScopes(secondEnvironmentId)).toEqual([
        { type: "vcs-status", cwd: "c" },
      ]);

      yield* Effect.all([releaseFirst, releaseSecond]);
    }),
  );

  it.effect("returns a release handle when a retained-scope listener throws", () =>
    Effect.gen(function* () {
      const activity = makeActivity();
      const environmentId = EnvironmentId.make("throwing-listener-environment");
      const removeListener = activity.onRetainedScopesChange(() => {
        throw new Error("listener failed");
      });

      const release = yield* activity.observeSubscription({
        environmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: "/workspace" },
      });
      expect(activity.retainedScopes(environmentId)).toEqual([
        { type: "vcs-status", cwd: "/workspace" },
      ]);

      yield* release;
      expect(activity.retainedScopes(environmentId)).toEqual([]);
      removeListener();
    }),
  );

  it.effect("ignores inactive and skips periodic reports while backgrounded", () => {
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    return Effect.gen(function* () {
      reports.length = 0;
      const appState = makeAppState();
      const activity = makeActivity(appState);
      const entries = yield* SubscriptionRef.make(
        new Map([[EnvironmentId.make("environment-reporter-test"), { enabled: true }]]),
      );
      let calls = 0;
      const registry = EnvironmentRegistry.EnvironmentRegistry.of({
        entries,
        run: () => {
          calls += 1;
          return Effect.void;
        },
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

      yield* Layer.build(
        activity.layerReporter.pipe(
          Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry)),
        ),
      );
      yield* TestClock.adjust("1 second");
      expect(calls).toBe(1);
      expect(
        spans
          .find((span) => span.name === "client.backgroundActivity.report")
          ?.attributes.get(ROUTINE_ATTRIBUTE),
      ).toBe(true);
      expect(
        spans
          .find((span) => span.name === "BackgroundActivity.forkEnvironmentReport")
          ?.attributes.get(ROUTINE_ATTRIBUTE),
      ).toBe(true);

      appState.change("background");
      yield* TestClock.adjust("1 second");
      expect(calls).toBe(2);

      yield* TestClock.adjust("150 seconds");
      expect(calls).toBe(2);

      appState.change("active");
      yield* TestClock.adjust("1 second");
      expect(calls).toBe(3);

      yield* TestClock.adjust("75 seconds");
      expect(calls).toBe(4);

      appState.change("inactive");
      yield* TestClock.adjust("75 seconds");
      expect(calls).toBe(5);
      expect(reports.at(-1)).toMatchObject({
        appState: "inactive",
        visible: true,
        focused: true,
        recentlyInteracted: true,
        ttlMs: 120_000,
      });

      appState.change("active");
      yield* TestClock.adjust("1 second");
      expect(calls).toBe(5);

      appState.change("background");
      yield* TestClock.adjust("1 second");
      expect(calls).toBe(6);
      expect(reports.at(-1)).toMatchObject({ appState: "background", visible: false });

      appState.change("unknown");
      yield* TestClock.adjust("90 seconds");
      expect(calls).toBe(6);
    }).pipe(Effect.withTracer(tracer));
  });

  // The test clock never advances on its own, like Android's JS timers in the background.
  it.effect("tells hosts about backgrounding without waiting on a timer", () =>
    Effect.gen(function* () {
      reports.length = 0;
      const appState = makeAppState();
      const sent = yield* Queue.unbounded<ClientActivityReportInput>();
      const registry = EnvironmentRegistry.EnvironmentRegistry.of({
        entries: yield* SubscriptionRef.make(
          new Map([[EnvironmentId.make("environment-reporter-test"), { enabled: true }]]),
        ),
        // The mocked request records its input as the report builds the call it passes here.
        run: () => Queue.offer(sent, reports.at(-1)!),
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

      yield* Layer.build(
        makeActivity(appState).layerReporter.pipe(
          Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry)),
        ),
      );

      appState.change("background");
      expect(yield* Queue.take(sent)).toMatchObject({
        appState: "background",
        visible: false,
        focused: false,
      });
    }),
  );

  it.effect("defers options.clientId until the first activity report and caches it", () =>
    Effect.gen(function* () {
      reports.length = 0;
      const appState = makeAppState();
      let clientIdCalls = 0;
      const activity = makeBackgroundActivity({
        clientKind: "mobile",
        clientId: Effect.sync(() => {
          clientIdCalls += 1;
          return `mobile-device-${clientIdCalls}`;
        }),
        appState: appState.source,
      });
      const entries = yield* SubscriptionRef.make(new Map<EnvironmentId, object>());
      const registry = EnvironmentRegistry.EnvironmentRegistry.of({
        entries,
        run: () => Effect.void,
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

      yield* Layer.build(
        activity.layerReporter.pipe(
          Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry)),
        ),
      );
      expect(clientIdCalls).toBe(0);

      // No environments yet, so a debounced flush should not resolve clientId either.
      yield* TestClock.adjust("1 second");
      expect(clientIdCalls).toBe(0);
      expect(reports).toHaveLength(0);

      // Disabled-only entries must skip both clientId lookup and activity reports.
      yield* SubscriptionRef.set(
        entries,
        new Map([[EnvironmentId.make("env-disabled"), { enabled: false }]]),
      );
      yield* TestClock.adjust("1 second");
      expect(clientIdCalls).toBe(0);
      expect(reports).toHaveLength(0);

      yield* SubscriptionRef.set(
        entries,
        new Map([
          [EnvironmentId.make("env-lazy-client-id"), { enabled: true }],
          [EnvironmentId.make("env-disabled"), { enabled: false }],
        ]),
      );
      yield* TestClock.adjust("1 second");
      expect(clientIdCalls).toBe(1);
      expect(reports).toHaveLength(1);
      expect(reports[0]?.environmentId).toBe(EnvironmentId.make("env-lazy-client-id"));
      expect(reports[0]?.clientId).toBe("mobile-device-1");

      appState.change("background");
      yield* TestClock.adjust("1 second");
      expect(clientIdCalls).toBe(1);
      expect(reports).toHaveLength(2);
      expect(reports[1]?.clientId).toBe("mobile-device-1");
    }),
  );

  it.effect(
    "skips unchanged environments on scope edits and stays within the 120s lease TTL over 5 minutes",
    () =>
      Effect.gen(function* () {
        reports.length = 0;
        const appState = makeAppState();
        const activity = makeActivity(appState);
        const envA = EnvironmentId.make("mobile-env-a");
        const envB = EnvironmentId.make("mobile-env-b");
        const entries = yield* SubscriptionRef.make(
          new Map([
            [envA, { enabled: true }],
            [envB, { enabled: true }],
          ]),
        );
        const registry = EnvironmentRegistry.EnvironmentRegistry.of({
          entries,
          run: () => Effect.void,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

        yield* Layer.build(
          activity.layerReporter.pipe(
            Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry)),
          ),
        );
        yield* TestClock.adjust("1 second");
        expect(reports.map((report) => report.environmentId)).toEqual([envA, envB]);
        expect(reports[0]?.ttlMs).toBe(120_000);

        const release = yield* activity.observeSubscription({
          environmentId: envA,
          method: WS_METHODS.subscribeVcsStatus,
          input: { cwd: "/workspace-a" },
        });
        yield* TestClock.adjust("1 second");
        expect(reports.slice(2).map((report) => report.environmentId)).toEqual([envA]);

        yield* release;
        yield* TestClock.adjust("1 second");

        // Advance 5 minutes from steady state and confirm every renewal stays within 120s TTL
        // at 75s spacing (>=60% fewer steady-state calls vs the prior 25s interval).
        reports.length = 0;
        yield* TestClock.adjust("300 seconds");
        const envBReports = reports.filter((report) => report.environmentId === envB);
        expect(envBReports).toHaveLength(4);
        for (let index = 1; index < envBReports.length; index += 1) {
          const previousAt = DateTime.toEpochMillis(envBReports[index - 1]!.observedAt);
          const currentAt = DateTime.toEpochMillis(envBReports[index]!.observedAt);
          expect(currentAt - previousAt).toBeLessThan(envBReports[index - 1]!.ttlMs!);
        }
      }),
  );

  it.effect(
    "re-reports immediately on WebSocket reconnect even within the unchanged-skip window",
    () =>
      Effect.gen(function* () {
        reports.length = 0;
        const appState = makeAppState();
        const activity = makeActivity(appState);
        const environmentId = EnvironmentId.make("mobile-reconnect-env");
        const entries = yield* SubscriptionRef.make(new Map([[environmentId, { enabled: true }]]));
        const connectionState = yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          phase: "connected",
          generation: 1,
        });
        const registry = EnvironmentRegistry.EnvironmentRegistry.of({
          entries,
          state: () => SubscriptionRef.get(connectionState),
          stateChanges: () => SubscriptionRef.changes(connectionState),
          run: () => Effect.void,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

        yield* Layer.build(
          activity.layerReporter.pipe(
            Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry)),
          ),
        );
        yield* TestClock.adjust("1 second");
        expect(reports).toHaveLength(1);

        const backoffState: SupervisorConnectionState = {
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          phase: "backoff",
          generation: 1,
        };
        const reconnectedState: SupervisorConnectionState = {
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          phase: "connected",
          generation: 2,
        };
        yield* SubscriptionRef.set(connectionState, backoffState);
        appState.change("background");
        yield* TestClock.adjust("1 second");
        appState.change("active");
        yield* TestClock.adjust("4 seconds");
        expect(reports).toHaveLength(1);

        yield* SubscriptionRef.set(connectionState, reconnectedState);
        yield* TestClock.adjust("1 second");
        expect(reports).toHaveLength(2);
      }),
  );

  it.effect("skips reporting while disconnected and reports immediately once connected", () =>
    Effect.gen(function* () {
      reports.length = 0;
      const appState = makeAppState();
      const activity = makeActivity(appState);
      const environmentId = EnvironmentId.make("mobile-disconnected-env");
      const entries = yield* SubscriptionRef.make(new Map([[environmentId, { enabled: true }]]));
      const connectionState = yield* SubscriptionRef.make<SupervisorConnectionState>({
        ...AVAILABLE_CONNECTION_STATE,
        desired: true,
        phase: "backoff",
        generation: 1,
      });
      let runCalls = 0;
      let delayDisconnectedLookup = false;
      const registry = EnvironmentRegistry.EnvironmentRegistry.of({
        entries,
        state: () =>
          Effect.gen(function* () {
            const current = yield* SubscriptionRef.get(connectionState);
            if (delayDisconnectedLookup && current.phase !== "connected") {
              yield* Effect.sleep("500 millis");
            }
            return current;
          }),
        stateChanges: () => SubscriptionRef.changes(connectionState),
        run: () => {
          runCalls += 1;
          return Effect.void;
        },
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

      yield* Layer.build(
        activity.layerReporter.pipe(
          Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry)),
        ),
      );
      yield* TestClock.adjust("1 second");
      expect(runCalls).toBe(0);
      expect(reports).toHaveLength(0);

      yield* TestClock.adjust("80 seconds");
      expect(runCalls).toBe(0);
      expect(reports).toHaveLength(0);

      // Reconnecting while a slow disconnected lookup is in flight must cancel it immediately.
      delayDisconnectedLookup = true;
      appState.change("background");
      yield* TestClock.adjust("100 millis");
      const reconnectedState: SupervisorConnectionState = {
        ...AVAILABLE_CONNECTION_STATE,
        desired: true,
        phase: "connected",
        generation: 2,
      };
      yield* SubscriptionRef.set(connectionState, reconnectedState);
      yield* TestClock.adjust("1 second");
      expect(runCalls).toBe(1);
      expect(reports).toHaveLength(1);
    }),
  );

  it.effect(
    "reports quick foreground resume promptly while a slow background report is in flight and prevents late acks from clobbering newer state",
    () =>
      Effect.gen(function* () {
        reports.length = 0;
        const appState = makeAppState();
        const activity = makeActivity(appState);
        const envA = EnvironmentId.make("mobile-quick-resume-a");
        const envB = EnvironmentId.make("mobile-quick-resume-b");
        const entries = yield* SubscriptionRef.make(
          new Map([
            [envA, { enabled: true }],
            [envB, { enabled: true }],
          ]),
        );
        const delivered: Array<{
          readonly atMs: number;
          readonly payload: ClientActivityReportInput;
        }> = [];
        const registry = EnvironmentRegistry.EnvironmentRegistry.of({
          entries,
          run: (environmentId: EnvironmentId) => {
            const payload = reports.at(-1)!;
            return Effect.gen(function* () {
              if (environmentId === envA && !payload.visible) {
                yield* Effect.sleep("2 seconds");
              }
              const atMs = yield* Clock.currentTimeMillis;
              delivered.push({ atMs, payload });
            });
          },
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

        yield* Layer.build(
          activity.layerReporter.pipe(
            Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry)),
          ),
        );

        // t = 0.25s: initial foreground report completes.
        yield* TestClock.adjust("1 second");
        const envADelivered = () =>
          delivered.filter((entry) => entry.payload.environmentId === envA);
        expect(envADelivered().map((entry) => [entry.atMs, entry.payload.visible])).toEqual([
          [250, true],
        ]);

        // t = 1.00s: app backgrounds; envA background RPC is delayed 2s (completes at t = 3.00s).
        appState.change("background");
        yield* TestClock.adjust("500 millis");

        // t = 1.50s: user quickly resumes while envA's background RPC is still in flight.
        appState.change("active");
        // t = 1.75s: foreground resume must be sent promptly (not dropped until the 75s heartbeat).
        yield* TestClock.adjust("500 millis");
        expect(envADelivered().map((entry) => [entry.atMs, entry.payload.visible])).toEqual([
          [250, true],
          [1750, true],
        ]);

        // t = 3.00s: delayed background RPC settles on the server; client must not let it clobber
        // foreground state and must re-assert foreground promptly (well before 75s) only for envA.
        yield* TestClock.adjust("1500 millis");
        expect(envADelivered().map((entry) => [entry.atMs, entry.payload.visible])).toEqual([
          [250, true],
          [1750, true],
          [3000, false],
          [3250, true],
        ]);
        expect(
          delivered
            .filter((entry) => entry.payload.environmentId === envB)
            .map((entry) => [entry.atMs, entry.payload.visible]),
        ).toEqual([
          [250, true],
          [1000, false],
          [1750, true],
        ]);

        // A subsequent scope edit on envB must skip envA, proving the late background ack did not
        // clobber envA's last-sent foreground state.
        const envACountBeforeScopeEdit = envADelivered().length;
        const releaseEnvBScope = yield* activity.observeSubscription({
          environmentId: envB,
          method: WS_METHODS.subscribeVcsStatus,
          input: { cwd: "/workspace-b" },
        });
        yield* TestClock.adjust("1 second");
        expect(envADelivered()).toHaveLength(envACountBeforeScopeEdit);
        yield* releaseEnvBScope;
      }),
  );

  it.effect(
    "does not stall foreground resume or rapid oscillations behind a slow background reconnect report and still re-asserts on late ack",
    () =>
      Effect.gen(function* () {
        reports.length = 0;
        const appState = makeAppState();
        const activity = makeActivity(appState);
        const environmentId = EnvironmentId.make("mobile-bg-reconnect-env");
        const entries = yield* SubscriptionRef.make(new Map([[environmentId, { enabled: true }]]));
        const connectionState = yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          phase: "connected",
          generation: 1,
        });
        let backgroundDelay: "none" | "timeout" | "late-ack" = "none";
        const delivered: Array<{
          readonly atMs: number;
          readonly payload: ClientActivityReportInput;
        }> = [];
        const registry = EnvironmentRegistry.EnvironmentRegistry.of({
          entries,
          state: () => SubscriptionRef.get(connectionState),
          stateChanges: () => SubscriptionRef.changes(connectionState),
          run: () => {
            const payload = reports.at(-1)!;
            const mode = !payload.visible ? backgroundDelay : "none";
            if (!payload.visible && backgroundDelay !== "none") {
              backgroundDelay = "none";
            }
            return Effect.gen(function* () {
              if (mode === "timeout") {
                return yield* Effect.never;
              }
              if (mode === "late-ack") {
                yield* Effect.sleep("3 seconds");
              }
              const atMs = yield* Clock.currentTimeMillis;
              delivered.push({ atMs, payload });
            });
          },
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

        yield* Layer.build(
          activity.layerReporter.pipe(
            Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry)),
          ),
        );

        // t = 0.25s: initial foreground report on generation 1.
        yield* TestClock.adjust("1 second");
        expect(delivered.map((entry) => [entry.atMs, entry.payload.visible])).toEqual([
          [250, true],
        ]);

        // t = 1.00s: app backgrounds normally.
        appState.change("background");
        yield* TestClock.adjust("400 millis");
        expect(delivered.map((entry) => [entry.atMs, entry.payload.visible])).toEqual([
          [250, true],
          [1000, false],
        ]);

        const setConnectionState = (
          phase: SupervisorConnectionState["phase"],
          generation: number,
        ) => {
          const nextState: SupervisorConnectionState = {
            ...AVAILABLE_CONNECTION_STATE,
            desired: true,
            phase,
            generation,
          };
          return SubscriptionRef.set(connectionState, nextState);
        };

        // t = 1.40s: reconnect while backgrounded with a stalled (never-settling) background RPC.
        backgroundDelay = "timeout";
        yield* setConnectionState("backoff", 1);
        yield* setConnectionState("connected", 2);
        yield* TestClock.adjust("250 millis");

        // t = 1.65s: user resumes; foreground report must go out promptly (not after the 15s timeout).
        appState.change("active");
        yield* TestClock.adjust("500 millis");
        expect(delivered.map((entry) => [entry.atMs, entry.payload.visible])).toEqual([
          [250, true],
          [1000, false],
          [1900, true],
        ]);

        // t = 2.15s: rapid oscillation back to background while the generation-2 reconnect RPC is
        // still stalled must also deliver immediately without waiting on the stalled attempt.
        appState.change("background");
        yield* TestClock.adjust("100 millis");
        expect(delivered.map((entry) => [entry.atMs, entry.payload.visible])).toEqual([
          [250, true],
          [1000, false],
          [1900, true],
          [2150, false],
        ]);

        // t = 2.25s: reconnect again while backgrounded, this time with a 3s delayed background RPC
        // (settles at t = 5.25s), then resume at t = 2.50s.
        backgroundDelay = "late-ack";
        yield* setConnectionState("backoff", 2);
        yield* setConnectionState("connected", 3);
        yield* TestClock.adjust("250 millis");

        appState.change("active");
        yield* TestClock.adjust("500 millis");
        expect(delivered.map((entry) => [entry.atMs, entry.payload.visible])).toEqual([
          [250, true],
          [1000, false],
          [1900, true],
          [2150, false],
          [2750, true],
        ]);

        // t = 5.25s: delayed reconnect background RPC settles late; client must re-assert foreground
        // promptly at t = 5.50s without waiting for the 75s heartbeat.
        yield* TestClock.adjust("3 seconds");
        expect(delivered.map((entry) => [entry.atMs, entry.payload.visible])).toEqual([
          [250, true],
          [1000, false],
          [1900, true],
          [2150, false],
          [2750, true],
          [5250, false],
          [5500, true],
        ]);
      }),
  );
  it.effect(
    "re-asserts once and then goes quiet when every report takes longer than the debounce",
    () =>
      Effect.gen(function* () {
        reports.length = 0;
        const appState = makeAppState();
        const activity = makeActivity(appState);
        const environmentId = EnvironmentId.make("mobile-slow-link-env");
        const entries = yield* SubscriptionRef.make(new Map([[environmentId, { enabled: true }]]));
        const sent: Array<readonly [number, boolean]> = [];
        const registry = EnvironmentRegistry.EnvironmentRegistry.of({
          entries,
          run: () => {
            const payload = reports.at(-1)!;
            return Effect.gen(function* () {
              sent.push([yield* Clock.currentTimeMillis, payload.visible]);
              yield* Effect.sleep("500 millis");
            });
          },
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

        yield* Layer.build(
          activity.layerReporter.pipe(
            Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry)),
          ),
        );
        yield* TestClock.adjust("1 second");
        expect(sent).toEqual([[250, true]]);

        // Background sends at 1.0s (acks 1.5s); resume sends at 1.35s (acks 1.85s). The background
        // ack lands while the resume is in flight, so one re-assert goes out at 1.75s.
        appState.change("background");
        yield* TestClock.adjust("100 millis");
        appState.change("active");
        yield* TestClock.adjust("10 seconds");
        expect(sent).toEqual([
          [250, true],
          [1000, false],
          [1350, true],
          [1750, true],
        ]);
      }),
  );

  it.effect(
    "does not stall a healthy environment behind a hanging state lookup on another environment and cleanly interrupts lookups on shutdown",
    () =>
      Effect.gen(function* () {
        reports.length = 0;
        const appState = makeAppState();
        const activity = makeActivity(appState);
        const envA = EnvironmentId.make("mobile-stalled-state-a");
        const envB = EnvironmentId.make("mobile-healthy-state-b");
        const entries = yield* SubscriptionRef.make(
          new Map([
            [envA, { enabled: true }],
            [envB, { enabled: true }],
          ]),
        );
        let envAStateCalls = 0;
        let stallEnvA = true;
        const sent: Array<readonly [number, EnvironmentId, boolean]> = [];
        const registry = EnvironmentRegistry.EnvironmentRegistry.of({
          entries,
          state: (environmentId: EnvironmentId) => {
            if (environmentId === envA) {
              envAStateCalls += 1;
              if (stallEnvA) return Effect.never;
            }
            return Effect.succeed({
              ...AVAILABLE_CONNECTION_STATE,
              desired: true,
              phase: "connected" as const,
              generation: 1,
            });
          },
          run: (environmentId: EnvironmentId) => {
            const payload = reports.at(-1)!;
            return Effect.gen(function* () {
              sent.push([yield* Clock.currentTimeMillis, environmentId, payload.visible]);
            });
          },
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

        const layerScope = yield* Scope.make();
        yield* Layer.buildWithScope(
          activity.layerReporter.pipe(
            Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry)),
          ),
          layerScope,
        );

        // t = 0.25s: envA's state lookup hangs for 2s (until t = 2.25s), while healthy envB
        // reports foreground immediately without waiting for envA.
        yield* TestClock.adjust("1 second");
        expect(sent).toEqual([[250, envB, true]]);

        // t = 1.00s: background then resume while envA's state lookup is still hanging; envB must
        // keep reporting immediately instead of stalling behind envA.
        appState.change("background");
        yield* TestClock.adjust("50 millis");
        appState.change("active");
        yield* TestClock.adjust("450 millis");

        expect(sent.filter(([, env]) => env === envB)).toEqual([
          [250, envB, true],
          [1000, envB, false],
          [1300, envB, true],
        ]);
        // Duplicate lookups must not pile up for envA while its state lookup is already in flight.
        expect(envAStateCalls).toBe(1);

        // t = 2.25s: envA's hanging lookup times out after 2s, falls back to undefined, and sends CURRENT foreground state.
        yield* TestClock.adjust("1 second");
        expect(sent.filter(([, env]) => env === envA)).toEqual([[2250, envA, true]]);

        // Closing the layer scope while a new lookup is hanging interrupts it without leaking sends.
        const releaseEnvA = yield* activity.observeSubscription({
          environmentId: envA,
          method: WS_METHODS.subscribeVcsStatus,
          input: { cwd: "/workspace-a" },
        });
        yield* TestClock.adjust("300 millis");
        expect(envAStateCalls).toBe(2);
        const sentCountBeforeClose = sent.length;
        yield* Scope.close(layerScope, Exit.void);
        yield* TestClock.adjust("30 seconds");
        expect(sent).toHaveLength(sentCountBeforeClose);
        stallEnvA = false;
        yield* releaseEnvA;
      }),
  );

  it.effect(
    "retries a failed or timed-out foreground renewal once within 2s before the 120s lease expires without looping",
    () =>
      Effect.gen(function* () {
        // Immediate RPC failure at t = 150.25s after a t = 61.25s active report (lease expires 181.25s).
        yield* Effect.scoped(
          Effect.gen(function* () {
            reports.length = 0;
            const appState = makeAppState();
            const activity = makeActivity(appState);
            const environmentId = EnvironmentId.make("mobile-retry-immediate");
            const entries = yield* SubscriptionRef.make(
              new Map([[environmentId, { enabled: true }]]),
            );
            const startMs = yield* Clock.currentTimeMillis;
            const attempts: Array<number> = [];
            let failMode: "none" | "once" | "always" = "none";
            const registry = EnvironmentRegistry.EnvironmentRegistry.of({
              entries,
              run: () =>
                Effect.gen(function* () {
                  attempts.push((yield* Clock.currentTimeMillis) - startMs);
                  if (failMode === "once") {
                    failMode = "none";
                    return yield* Effect.fail("transient-transport-failure");
                  }
                  if (failMode === "always") {
                    return yield* Effect.fail("server-offline");
                  }
                }),
            } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

            yield* Layer.build(
              activity.layerReporter.pipe(
                Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry)),
              ),
            );

            // t = 0.25s: initial foreground report.
            yield* TestClock.adjust("61 seconds");
            expect(attempts).toEqual([250]);

            // t = 61.00s -> 61.25s: active report succeeds (lease expires at 181.25s), suppressing 75.25s.
            const release = yield* activity.observeSubscription({
              environmentId,
              method: WS_METHODS.subscribeVcsStatus,
              input: { cwd: "/workspace-retry" },
            });
            yield* TestClock.adjust("1 second");
            expect(attempts).toEqual([250, 61250]);

            // Advance past 75.25s (skipped because 14s < 15s) to just before 150.25s.
            yield* TestClock.adjust("88 seconds");
            expect(attempts).toEqual([250, 61250]);

            // t = 150.25s: periodic renewal fails -> single bounded retry succeeds at 152.25s (< 181.25s).
            failMode = "once";
            yield* TestClock.adjust("10 seconds");
            expect(attempts).toEqual([250, 61250, 150250, 152250]);
            expect(attempts.at(-1)! - 61250).toBeLessThan(120_000);

            // If both the 225.25s renewal and its 227.25s retry fail, stop retrying until 300.25s.
            failMode = "always";
            yield* TestClock.adjust("139 seconds");
            expect(attempts).toEqual([250, 61250, 150250, 152250, 225250, 227250]);

            // Backgrounding while a retry is pending cancels the retry.
            failMode = "once";
            yield* TestClock.adjust("2 seconds");
            expect(attempts.at(-1)).toBe(300250);
            appState.change("background");
            yield* TestClock.adjust("10 seconds");
            expect(attempts).toEqual([250, 61250, 150250, 152250, 225250, 227250, 300250, 301000]);
            yield* release;
          }),
        );

        // Worst-case renewal: 150.25s hits 2s lookup stall + 15s RPC timeout (167.25s) ->
        // 169.25s retry hits 2s lookup stall -> retry dispatches at 171.25s (110s after 61.25s,
        // leaving 10s before the 181.25s lease expiry).
        yield* Effect.scoped(
          Effect.gen(function* () {
            reports.length = 0;
            const appState = makeAppState();
            const activity = makeActivity(appState);
            const environmentId = EnvironmentId.make("mobile-retry-timeout");
            const entries = yield* SubscriptionRef.make(
              new Map([[environmentId, { enabled: true }]]),
            );
            const startMs = yield* Clock.currentTimeMillis;
            const attempts: Array<number> = [];
            let stallLookup = false;
            let stalledLookupCount = 0;
            let hangNext = false;
            const registry = EnvironmentRegistry.EnvironmentRegistry.of({
              entries,
              state: () => {
                if (stallLookup) {
                  stalledLookupCount += 1;
                  return Effect.never;
                }
                return Effect.succeed({
                  ...AVAILABLE_CONNECTION_STATE,
                  desired: true,
                  phase: "connected" as const,
                  generation: 1,
                });
              },
              run: () =>
                Effect.gen(function* () {
                  attempts.push((yield* Clock.currentTimeMillis) - startMs);
                  if (hangNext) {
                    hangNext = false;
                    return yield* Effect.never;
                  }
                }),
            } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

            yield* Layer.build(
              activity.layerReporter.pipe(
                Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry)),
              ),
            );

            yield* TestClock.adjust("61 seconds");
            const release = yield* activity.observeSubscription({
              environmentId,
              method: WS_METHODS.subscribeVcsStatus,
              input: { cwd: "/workspace-timeout" },
            });
            yield* TestClock.adjust("89 seconds");
            expect(attempts).toEqual([250, 61250]);

            stallLookup = true;
            hangNext = true;
            yield* TestClock.adjust("22 seconds");
            expect(stalledLookupCount).toBe(2);
            expect(attempts).toEqual([250, 61250, 152250, 171250]);
            expect(attempts.at(-1)! - 61250).toBe(110_000);
            expect(attempts.at(-1)! - 61250).toBeLessThan(120_000);
            stallLookup = false;
            yield* release;
          }),
        );
      }),
  );
});
