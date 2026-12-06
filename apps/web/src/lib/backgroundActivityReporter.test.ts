import {
  AVAILABLE_CONNECTION_STATE,
  EnvironmentRegistry,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import { type ClientActivityReportInput, EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

const reports = vi.hoisted((): Array<ClientActivityReportInput> => []);

vi.mock("@t3tools/client-runtime/rpc", async (importOriginal) => {
  const { void: sent } = await import("effect/Effect");
  return {
    ...(await importOriginal<typeof import("@t3tools/client-runtime/rpc")>()),
    request: (_method: string, input: ClientActivityReportInput) => {
      reports.push(input);
      return sent;
    },
  };
});

import {
  layer,
  observeBackgroundActivitySubscription,
  retainedBackgroundScopes,
} from "./backgroundActivityReporter.ts";

describe("wasRecentlyInteracted", () => {
  it.effect("retains an observed subscription until its returned finalizer runs", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("environment-observation-test");
      const scope = { type: "vcs-status" as const, cwd: "/repo" };
      const releasePassive = yield* observeBackgroundActivitySubscription({
        environmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: scope.cwd, includeRemote: false },
      });
      expect(retainedBackgroundScopes(environmentId)).toEqual([]);
      const release = yield* observeBackgroundActivitySubscription({
        environmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: scope.cwd },
      });

      expect(retainedBackgroundScopes(environmentId)).toEqual([scope]);

      yield* releasePassive;
      expect(retainedBackgroundScopes(environmentId)).toEqual([scope]);

      yield* release;
      expect(retainedBackgroundScopes(environmentId)).toEqual([]);
    }),
  );
});

describe("layer", () => {
  let windowTarget: EventTarget;
  let documentTarget: EventTarget;
  let visibilityState: "visible" | "hidden";
  let focused: boolean;

  beforeEach(() => {
    reports.length = 0;
    windowTarget = new EventTarget();
    documentTarget = new EventTarget();
    visibilityState = "visible";
    focused = true;
    vi.stubGlobal("window", {
      addEventListener: windowTarget.addEventListener.bind(windowTarget),
      removeEventListener: windowTarget.removeEventListener.bind(windowTarget),
      localStorage: { getItem: () => "client", setItem: () => undefined },
    });
    vi.stubGlobal("document", {
      addEventListener: documentTarget.addEventListener.bind(documentTarget),
      removeEventListener: documentTarget.removeEventListener.bind(documentTarget),
      get visibilityState() {
        return visibilityState;
      },
      hasFocus: () => focused,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // As when an environment's connection is torn down while its report is in flight.
  it.effect("keeps reporting after a report is interrupted", () =>
    Effect.gen(function* () {
      const entries = yield* SubscriptionRef.make(
        new Map([[EnvironmentId.make("environment-reporter-test"), { enabled: true }]]),
      );
      let calls = 0;
      const registry = EnvironmentRegistry.EnvironmentRegistry.of({
        entries,
        run: () => {
          calls += 1;
          return calls === 1 ? Effect.failCause(Cause.interrupt()) : Effect.void;
        },
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

      yield* Layer.build(
        layer.pipe(Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry))),
      );
      yield* TestClock.adjust("1 second");
      expect(calls).toBe(1);

      yield* TestClock.adjust("75 seconds");
      expect(calls).toBe(2);
    }),
  );

  it.effect("keeps reporting after a report never settles", () =>
    Effect.gen(function* () {
      const entries = yield* SubscriptionRef.make(
        new Map([
          [EnvironmentId.make("environment-reporter-test"), { enabled: true }],
          [EnvironmentId.make("environment-disabled-test"), { enabled: false }],
        ]),
      );
      const reported: Array<EnvironmentId> = [];
      let calls = 0;
      const registry = EnvironmentRegistry.EnvironmentRegistry.of({
        entries,
        run: (environmentId: EnvironmentId) => {
          reported.push(environmentId);
          calls += 1;
          return calls === 1 ? Effect.never : Effect.void;
        },
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

      yield* Layer.build(
        layer.pipe(Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry))),
      );
      yield* TestClock.adjust("1 second");
      expect(calls).toBe(1);

      yield* TestClock.adjust("75 seconds");
      expect(calls).toBe(2);
      expect(reported).toEqual([
        EnvironmentId.make("environment-reporter-test"),
        EnvironmentId.make("environment-reporter-test"),
      ]);
    }),
  );

  it.effect(
    "stays within the 120s server lease TTL while cutting 5-minute steady-state TX by >=60%",
    () =>
      Effect.gen(function* () {
        const entries = yield* SubscriptionRef.make(
          new Map([[EnvironmentId.make("environment-steady-test"), { enabled: true }]]),
        );
        const registry = EnvironmentRegistry.EnvironmentRegistry.of({
          entries,
          run: () => Effect.void,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

        yield* Layer.build(
          layer.pipe(
            Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry)),
          ),
        );
        yield* TestClock.adjust("1 second");
        expect(reports).toHaveLength(1);
        expect(reports[0]?.ttlMs).toBe(120_000);

        // 5 minutes total: 5 reports at 75s intervals vs 13 previously at 25s intervals (61.5% fewer).
        yield* TestClock.adjust("300 seconds");
        expect(reports).toHaveLength(5);
        for (let index = 1; index < reports.length; index += 1) {
          const previousAt = DateTime.toEpochMillis(reports[index - 1]!.observedAt);
          const currentAt = DateTime.toEpochMillis(reports[index]!.observedAt);
          expect(currentAt - previousAt).toBeLessThan(reports[index - 1]!.ttlMs!);
        }
      }),
  );

  it.effect(
    "keeps renewing hidden tab leases within the 120s TTL while reporting visibility changes immediately",
    () =>
      Effect.gen(function* () {
        const entries = yield* SubscriptionRef.make(
          new Map([[EnvironmentId.make("environment-hidden-test"), { enabled: true }]]),
        );
        const registry = EnvironmentRegistry.EnvironmentRegistry.of({
          entries,
          run: () => Effect.void,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

        yield* Layer.build(
          layer.pipe(
            Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry)),
          ),
        );
        yield* TestClock.adjust("1 second");
        expect(reports).toHaveLength(1);

        visibilityState = "hidden";
        focused = false;
        documentTarget.dispatchEvent(new Event("visibilitychange"));
        yield* TestClock.adjust("1 second");
        expect(reports).toHaveLength(2);
        expect(reports.at(-1)).toMatchObject({
          visible: false,
          focused: false,
          appState: "background",
          ttlMs: 120_000,
        });

        // Duplicate unchanged hidden triggers within 25s are skipped.
        yield* TestClock.adjust("5 seconds");
        windowTarget.dispatchEvent(new Event("blur"));
        yield* TestClock.adjust("1 second");
        expect(reports).toHaveLength(2);

        // Hidden tabs still renew on the 75s cadence so server leases stay active under "performance".
        yield* TestClock.adjust("225 seconds");
        expect(reports.length).toBeGreaterThanOrEqual(5);
        for (let index = 2; index < reports.length; index += 1) {
          expect(reports[index]).toMatchObject({
            visible: false,
            focused: false,
            appState: "background",
            ttlMs: 120_000,
          });
          const previousAt = DateTime.toEpochMillis(reports[index - 1]!.observedAt);
          const currentAt = DateTime.toEpochMillis(reports[index]!.observedAt);
          expect(currentAt - previousAt).toBeLessThan(reports[index - 1]!.ttlMs!);
        }

        const countBeforeVisible = reports.length;
        visibilityState = "visible";
        focused = true;
        documentTarget.dispatchEvent(new Event("visibilitychange"));
        yield* TestClock.adjust("1 second");
        expect(reports).toHaveLength(countBeforeVisible + 1);
        expect(reports.at(-1)).toMatchObject({
          visible: true,
          focused: true,
          appState: "active",
        });
      }),
  );

  it.effect(
    "skips redundant sends to unchanged environments when another environment changes scope",
    () =>
      Effect.gen(function* () {
        const envA = EnvironmentId.make("environment-scope-a");
        const envB = EnvironmentId.make("environment-scope-b");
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
          layer.pipe(
            Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry)),
          ),
        );
        yield* TestClock.adjust("1 second");
        expect(reports.map((report) => report.environmentId)).toEqual([envA, envB]);

        reports.length = 0;
        const release = yield* observeBackgroundActivitySubscription({
          environmentId: envA,
          method: WS_METHODS.subscribeVcsStatus,
          input: { cwd: "/repo-a" },
        });
        yield* TestClock.adjust("1 second");
        expect(reports.map((report) => report.environmentId)).toEqual([envA]);

        yield* release;
      }),
  );

  it.effect(
    "re-reports immediately on WebSocket reconnect even within the unchanged-skip window",
    () =>
      Effect.gen(function* () {
        const environmentId = EnvironmentId.make("environment-reconnect-web");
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
          layer.pipe(
            Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry)),
          ),
        );
        yield* TestClock.adjust("1 second");
        expect(reports).toHaveLength(1);

        // Drop and reconnect 5s later (well inside the 25s unchanged-skip window).
        yield* TestClock.adjust("5 seconds");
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
        yield* SubscriptionRef.set(connectionState, reconnectedState);
        yield* TestClock.adjust("1 second");
        expect(reports).toHaveLength(2);
      }),
  );

  it.effect(
    "re-reports foreground immediately after a hidden report times out and re-asserts if a slow hidden report settles late",
    () =>
      Effect.gen(function* () {
        const environmentId = EnvironmentId.make("environment-timeout-restore");
        const entries = yield* SubscriptionRef.make(new Map([[environmentId, { enabled: true }]]));
        let hiddenMode: "normal" | "timeout" | "late-ack" = "timeout";
        const serverApplied: Array<{
          readonly atMs: number;
          readonly visible: boolean;
        }> = [];
        const registry = EnvironmentRegistry.EnvironmentRegistry.of({
          entries,
          run: () => {
            const payload = reports.at(-1)!;
            const mode = !payload.visible ? hiddenMode : "normal";
            if (!payload.visible && hiddenMode !== "normal") {
              hiddenMode = "normal";
            }
            return Effect.gen(function* () {
              if (mode === "timeout") {
                // Server applies the hidden report immediately, but its ack never returns (times out at 15s).
                serverApplied.push({
                  atMs: yield* Clock.currentTimeMillis,
                  visible: payload.visible,
                });
                return yield* Effect.never;
              }
              if (mode === "late-ack") {
                yield* Effect.sleep("3 seconds");
              }
              serverApplied.push({
                atMs: yield* Clock.currentTimeMillis,
                visible: payload.visible,
              });
            });
          },
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

        yield* Layer.build(
          layer.pipe(
            Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry)),
          ),
        );

        // t = 0.25s: initial foreground report completes.
        yield* TestClock.adjust("1 second");
        expect(serverApplied).toEqual([{ atMs: 250, visible: true }]);

        // t = 1.00s: hide window; hidden report sends at t = 1.25s, server applies it, ack times out at t = 16.25s.
        visibilityState = "hidden";
        focused = false;
        documentTarget.dispatchEvent(new Event("visibilitychange"));
        yield* TestClock.adjust("15500 millis");
        expect(serverApplied).toEqual([
          { atMs: 250, visible: true },
          { atMs: 1250, visible: false },
        ]);

        // t = 16.50s (inside the 25s unchanged-skip window from t = 0.25s): restore window.
        // Deduplication must not skip the foreground report until the 75s heartbeat.
        visibilityState = "visible";
        focused = true;
        documentTarget.dispatchEvent(new Event("visibilitychange"));
        yield* TestClock.adjust("1 second");
        expect(serverApplied).toEqual([
          { atMs: 250, visible: true },
          { atMs: 1250, visible: false },
          { atMs: 16750, visible: true },
        ]);

        // t = 17.50s: hide again with a 3s delayed hidden report (settles at t = 20.75s),
        // then restore at t = 18.00s while it is still in flight.
        hiddenMode = "late-ack";
        visibilityState = "hidden";
        focused = false;
        documentTarget.dispatchEvent(new Event("visibilitychange"));
        yield* TestClock.adjust("500 millis");

        visibilityState = "visible";
        focused = true;
        documentTarget.dispatchEvent(new Event("visibilitychange"));
        yield* TestClock.adjust("500 millis");
        expect(serverApplied).toEqual([
          { atMs: 250, visible: true },
          { atMs: 1250, visible: false },
          { atMs: 16750, visible: true },
          { atMs: 18250, visible: true },
        ]);

        // t = 20.75s: slow hidden report settles late; client must re-assert foreground promptly.
        yield* TestClock.adjust("3 seconds");
        expect(serverApplied).toEqual([
          { atMs: 250, visible: true },
          { atMs: 1250, visible: false },
          { atMs: 16750, visible: true },
          { atMs: 18250, visible: true },
          { atMs: 20750, visible: false },
          { atMs: 21000, visible: true },
        ]);
      }),
  );
  it.effect(
    "re-asserts once and then goes quiet when every report takes longer than the debounce",
    () =>
      Effect.gen(function* () {
        const environmentId = EnvironmentId.make("environment-slow-link");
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
          layer.pipe(
            Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry)),
          ),
        );
        yield* TestClock.adjust("1 second");
        expect(sent).toEqual([[250, true]]);

        // Hidden sends at 1.25s (acks 1.75s); visible sends at 1.55s (acks 2.05s). The hidden ack
        // lands while the visible report is in flight, so one re-assert goes out at 2.0s.
        visibilityState = "hidden";
        focused = false;
        documentTarget.dispatchEvent(new Event("visibilitychange"));
        yield* TestClock.adjust("300 millis");
        visibilityState = "visible";
        focused = true;
        documentTarget.dispatchEvent(new Event("visibilitychange"));
        yield* TestClock.adjust("10 seconds");
        expect(sent).toEqual([
          [250, true],
          [1250, false],
          [1550, true],
          [2000, true],
        ]);
      }),
  );
});
