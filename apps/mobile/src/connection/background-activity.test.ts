import {
  AVAILABLE_CONNECTION_STATE,
  EnvironmentRegistry,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import { type ClientActivityReportInput, EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

const appState = vi.hoisted(() => {
  const state: { current: string; listener: ((next: string) => void) | undefined } = {
    current: "active",
    listener: undefined,
  };
  return state;
});

vi.mock("react-native", () => ({
  AppState: {
    get currentState() {
      return appState.current;
    },
    addEventListener: (_event: string, listener: (next: string) => void) => {
      appState.listener = listener;
      return { remove: () => (appState.listener = undefined) };
    },
  },
}));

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

vi.mock("expo-secure-store", () => ({
  deleteItemAsync: vi.fn(),
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
}));

import * as MobileSecureStorage from "../persistence/mobile-secure-storage";
import * as MobileStorage from "../persistence/mobile-storage";
import { layerReporter } from "./background-activity";
import {
  onRetainedMobileBackgroundScopesChange,
  observeMobileBackgroundActivitySubscription,
  retainedMobileBackgroundScopes,
} from "./background-activity-scopes";

function setup() {
  appState.current = "active";
  appState.listener = undefined;
  reports.length = 0;
}

function changeAppState(next: string) {
  appState.current = next;
  appState.listener?.(next);
}

describe("mobile background activity", () => {
  it.effect("retains VCS demand only while the mobile subscription is active", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("mobile-environment");
      const releasePassive = yield* observeMobileBackgroundActivitySubscription({
        environmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: "/workspace", includeRemote: false },
      });
      expect(retainedMobileBackgroundScopes(environmentId)).toEqual([]);
      const release = yield* observeMobileBackgroundActivitySubscription({
        environmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: "/workspace" },
      });

      expect(retainedMobileBackgroundScopes(environmentId)).toEqual([
        { type: "vcs-status", cwd: "/workspace" },
      ]);

      yield* releasePassive;
      expect(retainedMobileBackgroundScopes(environmentId)).toEqual([
        { type: "vcs-status", cwd: "/workspace" },
      ]);

      yield* release;
      expect(retainedMobileBackgroundScopes(environmentId)).toEqual([]);
    }),
  );

  it.effect("keeps delimiter-containing environment and scope values distinct", () =>
    Effect.gen(function* () {
      const firstEnvironmentId = EnvironmentId.make("a");
      const secondEnvironmentId = EnvironmentId.make("a:vcs-status:b");
      const releaseFirst = yield* observeMobileBackgroundActivitySubscription({
        environmentId: firstEnvironmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: "b:vcs-status:c" },
      });
      const releaseSecond = yield* observeMobileBackgroundActivitySubscription({
        environmentId: secondEnvironmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: "c" },
      });

      expect(retainedMobileBackgroundScopes(firstEnvironmentId)).toEqual([
        { type: "vcs-status", cwd: "b:vcs-status:c" },
      ]);
      expect(retainedMobileBackgroundScopes(secondEnvironmentId)).toEqual([
        { type: "vcs-status", cwd: "c" },
      ]);

      yield* Effect.all([releaseFirst, releaseSecond]);
    }),
  );

  it.effect("returns a release handle when a retained-scope listener throws", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("throwing-listener-environment");
      const removeListener = onRetainedMobileBackgroundScopesChange(() => {
        throw new Error("listener failed");
      });

      const release = yield* observeMobileBackgroundActivitySubscription({
        environmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: "/workspace" },
      });
      expect(retainedMobileBackgroundScopes(environmentId)).toEqual([
        { type: "vcs-status", cwd: "/workspace" },
      ]);

      yield* release;
      expect(retainedMobileBackgroundScopes(environmentId)).toEqual([]);
      removeListener();
    }),
  );

  it.effect("ignores inactive and skips periodic reports while backgrounded", () =>
    Effect.gen(function* () {
      setup();
      const entries = yield* SubscriptionRef.make(
        new Map([[EnvironmentId.make("environment-reporter-test"), {}]]),
      );
      let calls = 0;
      const registry = EnvironmentRegistry.EnvironmentRegistry.of({
        entries,
        run: () => {
          calls += 1;
          return Effect.void;
        },
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
      const secureStorage = MobileSecureStorage.MobileSecureStorage.of({
        getItem: () => Effect.succeed("device"),
        setItem: () => Effect.void,
        removeItem: () => Effect.void,
      });

      yield* Layer.build(
        layerReporter.pipe(
          Layer.provide(MobileStorage.layer),
          Layer.provide(Layer.succeed(MobileSecureStorage.MobileSecureStorage, secureStorage)),
          Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry)),
        ),
      );
      yield* TestClock.adjust("1 second");
      expect(calls).toBe(1);

      changeAppState("background");
      yield* TestClock.adjust("1 second");
      expect(calls).toBe(2);

      yield* TestClock.adjust("150 seconds");
      expect(calls).toBe(2);

      changeAppState("active");
      yield* TestClock.adjust("1 second");
      expect(calls).toBe(3);

      yield* TestClock.adjust("75 seconds");
      expect(calls).toBe(4);

      changeAppState("inactive");
      yield* TestClock.adjust("75 seconds");
      expect(calls).toBe(5);
      expect(reports.at(-1)).toMatchObject({
        appState: "inactive",
        visible: true,
        focused: true,
        recentlyInteracted: true,
        ttlMs: 120_000,
      });

      changeAppState("active");
      yield* TestClock.adjust("1 second");
      expect(calls).toBe(5);

      changeAppState("background");
      yield* TestClock.adjust("1 second");
      expect(calls).toBe(6);
      expect(reports.at(-1)).toMatchObject({ appState: "background", visible: false });

      changeAppState("unknown");
      yield* TestClock.adjust("90 seconds");
      expect(calls).toBe(6);
    }),
  );

  it.effect(
    "skips redundant sends to unchanged environments and stays under 120s lease TTL over 5 minutes",
    () =>
      Effect.gen(function* () {
        setup();
        const envA = EnvironmentId.make("mobile-env-a");
        const envB = EnvironmentId.make("mobile-env-b");
        const entries = yield* SubscriptionRef.make(
          new Map([
            [envA, {}],
            [envB, {}],
          ]),
        );
        const registry = EnvironmentRegistry.EnvironmentRegistry.of({
          entries,
          run: () => Effect.void,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
        const secureStorage = MobileSecureStorage.MobileSecureStorage.of({
          getItem: () => Effect.succeed("device"),
          setItem: () => Effect.void,
          removeItem: () => Effect.void,
        });

        yield* Layer.build(
          layerReporter.pipe(
            Layer.provide(MobileStorage.layer),
            Layer.provide(Layer.succeed(MobileSecureStorage.MobileSecureStorage, secureStorage)),
            Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry)),
          ),
        );
        yield* TestClock.adjust("1 second");
        expect(reports.map((report) => report.environmentId)).toEqual([envA, envB]);
        expect(reports[0]?.ttlMs).toBe(120_000);

        const release = yield* observeMobileBackgroundActivitySubscription({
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
        setup();
        const environmentId = EnvironmentId.make("mobile-reconnect-env");
        const entries = yield* SubscriptionRef.make(new Map([[environmentId, {}]]));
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
        const secureStorage = MobileSecureStorage.MobileSecureStorage.of({
          getItem: () => Effect.succeed("device"),
          setItem: () => Effect.void,
          removeItem: () => Effect.void,
        });

        yield* Layer.build(
          layerReporter.pipe(
            Layer.provide(MobileStorage.layer),
            Layer.provide(Layer.succeed(MobileSecureStorage.MobileSecureStorage, secureStorage)),
            Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry)),
          ),
        );
        yield* TestClock.adjust("1 second");
        expect(reports).toHaveLength(1);

        // Drop and reconnect 5s later (inside the 25s unchanged-skip window).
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
});
